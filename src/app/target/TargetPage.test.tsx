// /target "Import to a new device": the blank UP Browser Extension path (no connection) and the
// connected-wallet path, with the real controller resolution and validation (only RPC and wallet mocked).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { getAddress, zeroAddress } from 'viem';

const PROFILE = getAddress('0x9a3dbca554e9f6b9257aaa24010da8377c57c17e');
const NEW_KEY = getAddress('0x5e1c0de0f9b12c2c3ab5a9c1f1b7d0d2a6e4b3c1');
const CONNECTED_EOA = getAddress('0x1111111111111111111111111111111111111111');

const mocks = vi.hoisted(() => ({
  wallet: {} as Record<string, unknown>,
  push: vi.fn(),
  client: { getCode: vi.fn() },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('@/contexts/WalletContext', () => ({ useWallet: () => mocks.wallet }));
vi.mock('@/components/wallet/WalletConnector', () => ({
  WalletConnector: () => <button type="button">Connect Wallet</button>,
  WalletConnectorCompact: () => null,
}));
vi.mock('@/components/wallet/ProfileCard', () => ({ ProfileCard: () => <div>selected profile</div> }));
vi.mock('@/components/search/ProfileSearch', () => ({
  ProfileSearch: ({ onSelect, network }: { onSelect: (p: unknown) => void; network?: string }) => (
    <button type="button" onClick={() => onSelect({ id: PROFILE.toLowerCase(), name: 'alice', fullName: null, profileImages: [] })}>
      pick profile on {network}
    </button>
  ),
}));
vi.mock('@/components/migration/QRGenerator', () => ({
  QRGenerator: ({ deepLinkUrl }: { deepLinkUrl: string }) => <div data-testid="auth-link">{deepLinkUrl}</div>,
}));
vi.mock('viem', async (importOriginal) => ({ ...(await importOriginal<typeof import('viem')>()), createPublicClient: () => mocks.client }));

import TargetPage from './page';
import { ensureWalletChain } from '@/lib/wallet/upExtension';

const rpcError = (code: number, message = 'error') => Object.assign(new Error(message), { code });

type Handler = (params: unknown) => unknown;
let announce: (() => void) | null = null;

/** Installs a blank UP Browser Extension that answers EIP-6963 requests. */
function installBlankExtension(overrides: Partial<Record<string, Handler>> = {}) {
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
    up_import: () => NEW_KEY,
    ...overrides,
  };
  const request = vi.fn(async ({ method, params }: { method: string; params?: unknown }) => {
    const handler = handlers[method];
    if (!handler) throw rpcError(-32601);
    return handler(params);
  });
  const provider = { request };
  announce = () =>
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', {
        detail: { info: { rdns: 'cloud.universalprofile', name: 'Universal Profiles' }, provider },
      })
    );
  window.addEventListener('eip6963:requestProvider', announce);
  return { request, setChain: (id: string) => (chainId = id) };
}

function disconnectedWallet() {
  Object.assign(mocks.wallet, {
    address: null,
    isConnected: false,
    isConnecting: false,
    network: 'mainnet',
    error: null,
    connectError: null,
    walletSource: null,
    isInMiniAppContext: false,
    isUpWallet: false,
    extensionHasNoProfile: false,
    ensureWalletNetwork: vi.fn().mockResolvedValue(undefined),
    requestUpImport: vi.fn(),
    disconnect: vi.fn(),
  });
}

async function startExtensionFlow(network: 'Mainnet' | 'Testnet' = 'Mainnet') {
  render(<TargetPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create a new key in the UP Browser Extension' }));
  if (network === 'Testnet') fireEvent.click(screen.getByRole('button', { name: 'Testnet' }));
  fireEvent.click(screen.getByRole('button', { name: /pick profile on/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Create a new key in the UP Browser Extension' }));
}

beforeEach(() => {
  for (const k of Object.keys(mocks.wallet)) delete mocks.wallet[k];
  disconnectedWallet();
  mocks.push.mockReset();
  mocks.client.getCode.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  if (announce) window.removeEventListener('eip6963:requestProvider', announce);
  announce = null;
  delete (window as { lukso?: unknown }).lukso;
});

describe('/target with a blank UP Browser Extension', () => {
  it('creates a key without connecting and shows it in full with the link', async () => {
    const ext = installBlankExtension();
    await startExtensionFlow();

    expect(await screen.findByTestId('controller-address')).toHaveTextContent(NEW_KEY);
    expect(screen.getByRole('button', { name: 'Copy controller address' })).toBeInTheDocument();
    expect(screen.getByTestId('auth-link')).toHaveTextContent(`controller=${NEW_KEY}`);
    expect(screen.getByTestId('auth-link')).toHaveTextContent('network=mainnet');
    const methods = ext.request.mock.calls.map(([a]) => a.method);
    expect(methods).not.toContain('eth_requestAccounts');
    expect(ext.request).toHaveBeenCalledWith({ method: 'up_import', params: [PROFILE] });
    expect(mocks.client.getCode).toHaveBeenCalledWith({ address: NEW_KEY });
  });

  it('rejects a zero address from the extension and builds no link', async () => {
    installBlankExtension({ up_import: () => zeroAddress });
    await startExtensionFlow();
    expect(await screen.findByText(/zero address/)).toBeInTheDocument();
    expect(screen.queryByTestId('auth-link')).toBeNull();
    expect(screen.queryByTestId('controller-address')).toBeNull();
  });

  it('shows a cancelled import and does not fall back to any address', async () => {
    installBlankExtension({
      up_import: () => {
        throw rpcError(4001, 'User rejected');
      },
    });
    mocks.wallet.address = CONNECTED_EOA; // must never be used
    await startExtensionFlow();
    expect(await screen.findByText(/cancelled in the extension/)).toBeInTheDocument();
    expect(screen.queryByTestId('auth-link')).toBeNull();
    // retry is possible
    expect(screen.getByRole('button', { name: 'Create a new key in the UP Browser Extension' })).toBeEnabled();
  });

  it('switches the extension to the selected network before up_import', async () => {
    const ext = installBlankExtension();
    await startExtensionFlow('Testnet');
    expect(await screen.findByTestId('controller-address')).toHaveTextContent(NEW_KEY);
    expect(ext.request).toHaveBeenCalledWith({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1069' }] });
    expect(screen.getByTestId('auth-link')).toHaveTextContent('network=testnet');
  });

  it('blocks on a failed contract check and re-checks without a second prompt', async () => {
    const ext = installBlankExtension();
    mocks.client.getCode.mockRejectedValueOnce(new Error('fetch failed'));
    await startExtensionFlow();
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByTestId('controller-address')).toHaveTextContent(NEW_KEY);
    expect(ext.request.mock.calls.filter(([a]) => a.method === 'up_import')).toHaveLength(1);
  });

  it('shows the install hint when no extension is found', async () => {
    render(<TargetPage />);
    const hint = await screen.findByTestId('extension-install-hint');
    expect(hint).toHaveTextContent('UP Browser Extension not found');
    expect(screen.getByRole('link', { name: 'universalprofile.app' })).toHaveAttribute('href', 'https://universalprofile.app');
    expect(screen.getByRole('button', { name: 'Connect Wallet' })).toBeInTheDocument();
  });

  it('shows the connect error of a blank extension next to the action', async () => {
    installBlankExtension();
    mocks.wallet.extensionHasNoProfile = true;
    mocks.wallet.connectError = 'Your UP Browser Extension has no profile yet, so it cannot connect.';
    render(<TargetPage />);
    expect(await screen.findByRole('button', { name: 'Create a new key in the UP Browser Extension' })).toBeInTheDocument();
    expect(screen.getByText(/so it cannot connect/)).toBeInTheDocument();
  });
});

describe('/target with a connected wallet', () => {
  function connected(extra: Record<string, unknown>) {
    Object.assign(mocks.wallet, { isConnected: true, network: 'mainnet', ...extra });
  }

  /** A connected wallet on LUKSO Testnet, while the app's `network` still says mainnet. */
  function connectedOnTestnet(onSwitch: 'accept' | 'refuse', extra: Record<string, unknown>) {
    let chain = '0x1069';
    const request = vi.fn(async ({ method }: { method: string; params?: unknown }) => {
      if (method === 'eth_chainId') return chain;
      if (onSwitch === 'refuse') throw rpcError(4001);
      chain = '0x2a';
      return null;
    });
    connected({
      ensureWalletNetwork: (network: 'mainnet' | 'testnet') => ensureWalletChain({ request }, network, 'wallet'),
      ...extra,
    });
    return request;
  }

  async function generate() {
    render(<TargetPage />);
    fireEvent.click(await screen.findByRole('button', { name: /pick profile on mainnet/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Authorization Link' }));
  }

  it('wallet on another network: requests a switch, then imports', async () => {
    const requestUpImport = vi.fn().mockResolvedValue(NEW_KEY);
    const request = connectedOnTestnet('accept', { address: PROFILE, walletSource: 'injected', isUpWallet: true, requestUpImport });
    await generate();
    expect(await screen.findByTestId('controller-address')).toHaveTextContent(NEW_KEY);
    expect(request).toHaveBeenCalledWith({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2a' }] });
    expect(request.mock.invocationCallOrder.at(-1)).toBeLessThan(requestUpImport.mock.invocationCallOrder[0]);
  });

  it.each([
    ['UP extension', { address: PROFILE, walletSource: 'injected', isUpWallet: true }],
    ['WalletConnect', { address: CONNECTED_EOA, walletSource: 'walletconnect', isUpWallet: false }],
  ])('%s on another network: a refused switch blocks with a message and builds no link', async (_name, wallet) => {
    const requestUpImport = vi.fn().mockResolvedValue(null);
    connectedOnTestnet('refuse', { ...wallet, requestUpImport });
    await generate();
    expect(await screen.findByText('Your wallet is on LUKSO Testnet. Switch your wallet to LUKSO and try again.')).toBeInTheDocument();
    expect(requestUpImport).not.toHaveBeenCalled();
    expect(mocks.client.getCode).not.toHaveBeenCalled();
    expect(screen.queryByTestId('auth-link')).toBeNull();
    expect(screen.queryByTestId('controller-address')).toBeNull();
  });

  it('UP extension with a profile: an up_import error is shown and the connected address is not used', async () => {
    connected({
      address: PROFILE,
      walletSource: 'injected',
      isUpWallet: true,
      requestUpImport: vi.fn().mockRejectedValue(rpcError(4001)),
    });
    render(<TargetPage />);
    fireEvent.click(await screen.findByRole('button', { name: /pick profile on mainnet/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Authorization Link' }));
    expect(await screen.findByText(/cancelled in the extension/)).toBeInTheDocument();
    expect(screen.queryByTestId('auth-link')).toBeNull();
    expect(mocks.client.getCode).not.toHaveBeenCalled();
  });

  it('generic wallet: uses the validated connected EOA when up_import is not supported', async () => {
    connected({
      address: CONNECTED_EOA,
      walletSource: 'walletconnect',
      isUpWallet: false,
      requestUpImport: vi.fn().mockResolvedValue(null),
    });
    render(<TargetPage />);
    fireEvent.click(await screen.findByRole('button', { name: /pick profile on mainnet/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Authorization Link' }));
    expect(await screen.findByTestId('controller-address')).toHaveTextContent(CONNECTED_EOA);
    expect(screen.getByText(/connected address is used as the new controller/)).toBeInTheDocument();
    expect(mocks.client.getCode).toHaveBeenCalledWith({ address: CONNECTED_EOA });
  });

  it('generic wallet: a contract account is refused', async () => {
    mocks.client.getCode.mockResolvedValue('0x6080');
    connected({
      address: CONNECTED_EOA,
      walletSource: 'walletconnect',
      isUpWallet: false,
      requestUpImport: vi.fn().mockResolvedValue(null),
    });
    render(<TargetPage />);
    fireEvent.click(await screen.findByRole('button', { name: /pick profile on mainnet/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Authorization Link' }));
    await waitFor(() => expect(screen.getByText(/smart contract/)).toBeInTheDocument());
    expect(screen.queryByTestId('auth-link')).toBeNull();
  });
});
