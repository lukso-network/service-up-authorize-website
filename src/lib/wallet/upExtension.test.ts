import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ensureWalletChain,
  findUpExtensionProvider,
  isNoProfilesError,
  upImportErrorFromWallet,
  UpImportError,
  UP_EXTENSION_RDNS,
  type Eip1193Provider,
} from './upExtension';

const rpcError = (code: number, message = 'error') => Object.assign(new Error(message), { code });

/** A window-like event target that answers EIP-6963 requests with the given announcements. */
function fakeWindow(announcements: { rdns: string; provider: Eip1193Provider }[], extra: Record<string, unknown> = {}) {
  const target = new EventTarget();
  target.addEventListener('eip6963:requestProvider', () => {
    for (const a of announcements) {
      target.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', { detail: { info: { rdns: a.rdns, name: a.rdns }, provider: a.provider } })
      );
    }
  });
  return Object.assign(target, extra) as unknown as Window & { lukso?: unknown };
}

const provider = (name: string): Eip1193Provider & { name: string } => ({ name, request: vi.fn() });

describe('findUpExtensionProvider', () => {
  it('finds the UP Browser Extension by EIP-6963 rdns', async () => {
    const metamask = provider('metamask');
    const up = provider('up');
    const win = fakeWindow([
      { rdns: 'io.metamask', provider: metamask },
      { rdns: UP_EXTENSION_RDNS, provider: up },
    ]);
    expect(await findUpExtensionProvider(win, 50)).toBe(up);
  });

  it('ignores the UP! app rdns and other wallets', async () => {
    const win = fakeWindow([
      { rdns: 'cloud.universalprofile.mobile', provider: provider('app') },
      { rdns: 'io.metamask', provider: provider('mm') },
    ]);
    expect(await findUpExtensionProvider(win, 20)).toBeNull();
  });

  it('falls back to window.lukso, never window.ethereum', async () => {
    const lukso = provider('lukso');
    expect(await findUpExtensionProvider(fakeWindow([], { lukso, ethereum: provider('eth') }), 20)).toBe(lukso);
    expect(await findUpExtensionProvider(fakeWindow([], { ethereum: provider('eth') }), 20)).toBeNull();
  });
});

describe('ensureWalletChain', () => {
  afterEach(() => vi.useRealTimers());

  it('does nothing when the extension is already on the network', async () => {
    const request = vi.fn().mockResolvedValue('0x2a');
    await ensureWalletChain({ request }, 'mainnet');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('asks the extension to switch, then checks again', async () => {
    let chain = '0x1069';
    const request = vi.fn(async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') {
        expect(params).toEqual([{ chainId: '0x2a' }]);
        chain = '0x2a';
        return null;
      }
      throw new Error('unexpected');
    });
    await ensureWalletChain({ request }, 'mainnet');
    expect(request).toHaveBeenCalledWith({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2a' }] });
  });

  it('tells the user to switch when the switch fails', async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0x1069';
      throw rpcError(4001);
    });
    const err = await ensureWalletChain({ request }, 'mainnet').catch((e) => e);
    expect(err).toBeInstanceOf(UpImportError);
    expect(err.kind).toBe('wrong-network');
    expect(err.message).toBe('Your UP Browser Extension is on LUKSO Testnet. Switch the extension to LUKSO and try again.');
  });

  it('waits for an extension that reports the new chain only some time after accepting the switch', async () => {
    vi.useFakeTimers();
    let chain = '0x1069';
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return chain;
      setTimeout(() => {
        chain = '0x2a';
      }, 1100);
      return null;
    });
    let done = false;
    const result = ensureWalletChain({ request }, 'mainnet').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toBe(true);
    await result;
    expect(request.mock.calls.filter(([a]) => a.method === 'wallet_switchEthereumChain')).toHaveLength(1);
  });

  it('reports a switch that did not change the chain after about 5 seconds', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async ({ method }: { method: string }) => (method === 'eth_chainId' ? 1 : null));
    let error: unknown = null;
    const result = ensureWalletChain({ request }, 'testnet').catch((e) => {
      error = e;
    });
    await vi.advanceTimersByTimeAsync(4500);
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(error).toMatchObject({ kind: 'wrong-network' });
  });

  it('speaks of "your wallet" for a connected wallet', async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return 8453;
      throw rpcError(4001);
    });
    await expect(ensureWalletChain({ request }, 'mainnet', 'wallet')).rejects.toThrow(
      'Your wallet is on network 8453. Switch your wallet to LUKSO and try again.'
    );
  });
});

describe('wallet errors', () => {
  it('recognizes the blank-extension connect error, also when wrapped', () => {
    expect(isNoProfilesError(rpcError(-32001, "You don't have any profiles."))).toBe(true);
    expect(isNoProfilesError({ shortMessage: 'Resource not found', cause: rpcError(-32001) })).toBe(true);
    expect(isNoProfilesError(new Error("You don't have any profiles."))).toBe(true);
    expect(isNoProfilesError(rpcError(4001))).toBe(false);
  });

  it('maps up_import errors to plain English', () => {
    expect(upImportErrorFromWallet(rpcError(4001), 'mainnet')).toMatchObject({ kind: 'rejected' });
    expect(upImportErrorFromWallet(rpcError(4001), 'mainnet').message).toMatch(/already imported/);
    expect(upImportErrorFromWallet(rpcError(-32602), 'testnet').message).toMatch(/not a Universal Profile on LUKSO Testnet/);
    expect(upImportErrorFromWallet(rpcError(-32603), 'mainnet')).toMatchObject({ kind: 'internal' });
    expect(upImportErrorFromWallet({ data: { originalError: { code: 4001 } }, code: -32603 }, 'mainnet')).toMatchObject({ kind: 'rejected' });
    expect(upImportErrorFromWallet(new Error('boom'), 'mainnet').message).toMatch(/boom/);
  });
});
