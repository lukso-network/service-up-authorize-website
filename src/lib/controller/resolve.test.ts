import { describe, it, expect, vi } from 'vitest';
import { getAddress, zeroAddress } from 'viem';
import { createKeyWithExtension, resolveConnectedController, validateCandidate, MESSAGE_NO_EXTENSION } from './resolve';
import { CONTROLLER_MESSAGES } from './validate';
import { wrongNetworkError } from '@/lib/wallet/upExtension';

const PROFILE = getAddress('0x9a3dbca554e9f6b9257aaa24010da8377c57c17e');
const NEW_KEY = getAddress('0x5e1c0de0f9b12c2c3ab5a9c1f1b7d0d2a6e4b3c1');
const OTHER_EOA = getAddress('0x1111111111111111111111111111111111111111');

const rpcError = (code: number, message = 'error') => Object.assign(new Error(message), { code });
const noCode = vi.fn().mockResolvedValue(undefined);

type Handler = (params: unknown) => unknown;

/**
 * A blank UP Browser Extension: eth_requestAccounts is refused (-32001, no profiles),
 * eth_chainId and up_import answer as configured.
 */
function blankExtension(overrides: Partial<Record<string, Handler>> = {}) {
  let chainId = '0x2a';
  const handlers: Record<string, Handler> = {
    eth_requestAccounts: () => {
      throw rpcError(-32001, "You don't have any profiles.");
    },
    eth_chainId: () => chainId,
    wallet_switchEthereumChain: (params) => {
      chainId = (params as [{ chainId: string }])[0].chainId;
      return null;
    },
    up_import: () => NEW_KEY.toLowerCase(),
    ...overrides,
  };
  const request = vi.fn(async ({ method, params }: { method: string; params?: unknown }) => {
    const handler = handlers[method];
    if (!handler) throw rpcError(-32601, `Method ${method} not found`);
    return handler(params);
  });
  return {
    request,
    setChain: (id: string) => {
      chainId = id;
    },
    methods: () => request.mock.calls.map(([args]) => args.method),
  };
}

describe('createKeyWithExtension (blank UP Browser Extension)', () => {
  it('creates a key without eth_requestAccounts and returns it checksummed', async () => {
    const ext = blankExtension();
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'mainnet', getCode: noCode });
    expect(result).toEqual({ ok: true, controller: NEW_KEY, source: 'up_import' });
    expect(ext.methods()).toEqual(['eth_chainId', 'up_import']);
    expect(ext.request).toHaveBeenCalledWith({ method: 'up_import', params: [PROFILE] });
  });

  it('rejects a zero address from up_import', async () => {
    const ext = blankExtension({ up_import: () => zeroAddress });
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'mainnet', getCode: noCode });
    expect(result).toMatchObject({ ok: false, stage: 'validation', reason: 'zero', message: CONTROLLER_MESSAGES.zero });
  });

  it('rejects the profile address and contract addresses from up_import', async () => {
    const asProfile = await createKeyWithExtension({
      provider: blankExtension({ up_import: () => PROFILE }),
      profileAddress: PROFILE,
      network: 'mainnet',
      getCode: noCode,
    });
    expect(asProfile).toMatchObject({ ok: false, reason: 'profile' });

    const contract = await createKeyWithExtension({
      provider: blankExtension(),
      profileAddress: PROFILE,
      network: 'mainnet',
      getCode: vi.fn().mockResolvedValue('0x6080'),
    });
    expect(contract).toMatchObject({ ok: false, reason: 'contract' });
  });

  it('shows the rejection (4001) and does not fall back', async () => {
    const ext = blankExtension({
      up_import: () => {
        throw rpcError(4001, 'User rejected the request.');
      },
    });
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'mainnet', getCode: noCode });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('wallet');
      expect(result.message).toMatch(/cancelled in the extension/);
      expect(result.candidate).toBeUndefined();
    }
  });

  it('explains an address that is not a profile on this network (-32602)', async () => {
    const ext = blankExtension({
      up_import: () => {
        throw rpcError(-32602, 'Invalid params');
      },
    });
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'testnet', getCode: noCode });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
    if (!result.ok) expect(result.message).toMatch(/not a Universal Profile on LUKSO Testnet/);
  });

  it('switches the extension to the profile network before up_import', async () => {
    const ext = blankExtension();
    ext.setChain('0x1069'); // LUKSO Testnet
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'mainnet', getCode: noCode });
    expect(result.ok).toBe(true);
    expect(ext.methods()).toEqual(['eth_chainId', 'wallet_switchEthereumChain', 'eth_chainId', 'up_import']);
    expect(ext.request).toHaveBeenCalledWith({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2a' }] });
  });

  it('asks the user to switch when the extension cannot switch, and never calls up_import', async () => {
    const ext = blankExtension({
      wallet_switchEthereumChain: () => {
        throw rpcError(4902, 'Unrecognized chain');
      },
    });
    ext.setChain('0x1');
    const result = await createKeyWithExtension({ provider: ext, profileAddress: PROFILE, network: 'testnet', getCode: noCode });
    expect(result).toMatchObject({
      ok: false,
      stage: 'wallet',
      message: 'Your UP Browser Extension is on network 1. Switch the extension to LUKSO Testnet and try again.',
    });
    expect(ext.methods()).not.toContain('up_import');
  });

  it('keeps the candidate when the contract check fails, so it can be re-checked without a new prompt', async () => {
    const ext = blankExtension();
    const result = await createKeyWithExtension({
      provider: ext,
      profileAddress: PROFILE,
      network: 'mainnet',
      getCode: vi.fn().mockRejectedValue(new Error('network down')),
    });
    expect(result).toMatchObject({ ok: false, reason: 'unchecked', candidate: NEW_KEY.toLowerCase(), source: 'up_import' });

    const recheck = await validateCandidate(NEW_KEY.toLowerCase(), 'up_import', PROFILE, 'mainnet', noCode);
    expect(recheck).toEqual({ ok: true, controller: NEW_KEY, source: 'up_import' });
    expect(ext.methods().filter((m) => m === 'up_import')).toHaveLength(1);
  });

  it('reports a missing extension', async () => {
    const result = await createKeyWithExtension({ provider: null, profileAddress: PROFILE, network: 'mainnet', getCode: noCode });
    expect(result).toEqual({ ok: false, stage: 'wallet', message: MESSAGE_NO_EXTENSION });
  });

  it('rejects an empty up_import answer', async () => {
    const result = await createKeyWithExtension({
      provider: blankExtension({ up_import: () => null }),
      profileAddress: PROFILE,
      network: 'mainnet',
      getCode: noCode,
    });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
  });
});

describe('resolveConnectedController', () => {
  const base = {
    profileAddress: PROFILE,
    network: 'mainnet' as const,
    getCode: noCode,
    ensureNetwork: async () => {},
  };

  it.each(['up', 'eoa'] as const)('%s wallet on another network: no up_import, no fallback, no contract check', async (walletKind) => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    const requestUpImport = vi.fn();
    const ensureNetwork = vi.fn().mockRejectedValue(wrongNetworkError(4201, 'mainnet', 'wallet'));
    const result = await resolveConnectedController({
      ...base,
      getCode,
      walletKind,
      connectedAddress: OTHER_EOA,
      ensureNetwork,
      requestUpImport,
    });
    expect(result).toEqual({
      ok: false,
      stage: 'wallet',
      message: 'Your wallet is on LUKSO Testnet. Switch your wallet to LUKSO and try again.',
    });
    expect(ensureNetwork).toHaveBeenCalledWith('mainnet');
    expect(requestUpImport).not.toHaveBeenCalled();
    expect(getCode).not.toHaveBeenCalled();
  });

  it('generic wallet: no fallback when the network changed while up_import was pending', async () => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    const result = await resolveConnectedController({
      ...base,
      getCode,
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      ensureNetwork: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(wrongNetworkError(8453, 'mainnet', 'wallet')),
      requestUpImport: async () => {
        throw rpcError(-32601, 'method not found');
      },
    });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
    expect(getCode).not.toHaveBeenCalled();
  });

  it('UP wallet: uses the up_import result', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'up',
      connectedAddress: PROFILE,
      requestUpImport: async () => ({ controllerAddress: NEW_KEY }),
    });
    expect(result).toEqual({ ok: true, controller: NEW_KEY, source: 'up_import' });
  });

  it('UP wallet: never falls back to the connected address when up_import fails', async () => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    const result = await resolveConnectedController({
      ...base,
      getCode,
      walletKind: 'up',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => {
        throw rpcError(4001);
      },
    });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
    if (!result.ok) expect(result.message).toMatch(/cancelled/);
    expect(getCode).not.toHaveBeenCalled();
  });

  it('UP wallet: no answer at all is an error, not a fallback', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'up',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => null,
    });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
  });

  it('UP wallet: a zero address from up_import is rejected', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'up',
      connectedAddress: PROFILE,
      requestUpImport: async () => zeroAddress,
    });
    expect(result).toMatchObject({ ok: false, reason: 'zero' });
  });

  it('generic wallet: falls back to the connected EOA when up_import is not supported, and validates it', async () => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    const result = await resolveConnectedController({
      ...base,
      getCode,
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => {
        throw rpcError(-32601, 'method not found');
      },
    });
    expect(result).toEqual({ ok: true, controller: OTHER_EOA, source: 'eoa_fallback' });
    expect(getCode).toHaveBeenCalledWith(OTHER_EOA, 'mainnet');
  });

  it('generic wallet: WalletConnect (cannot be asked) uses the connected EOA', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => null,
    });
    expect(result).toMatchObject({ ok: true, source: 'eoa_fallback' });
  });

  it('generic wallet: a contract account (e.g. a profile over WalletConnect) is rejected', async () => {
    const result = await resolveConnectedController({
      ...base,
      getCode: vi.fn().mockResolvedValue('0x6080'),
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => null,
    });
    expect(result).toMatchObject({ ok: false, reason: 'contract', source: 'eoa_fallback' });
  });

  it('generic wallet: the fallback is blocked when its check fails', async () => {
    const result = await resolveConnectedController({
      ...base,
      getCode: vi.fn().mockRejectedValue(new Error('rpc')),
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => null,
    });
    expect(result).toMatchObject({ ok: false, reason: 'unchecked' });
  });

  it('generic wallet: a cancelled up_import is respected', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => {
        throw rpcError(4001);
      },
    });
    expect(result).toMatchObject({ ok: false, stage: 'wallet' });
  });

  it('generic wallet: an invalid up_import answer is rejected, not replaced by the fallback', async () => {
    const result = await resolveConnectedController({
      ...base,
      walletKind: 'eoa',
      connectedAddress: OTHER_EOA,
      requestUpImport: async () => '0x1234',
    });
    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
  });
});
