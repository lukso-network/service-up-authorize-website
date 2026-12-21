// The real WalletContext: which wallets count as Universal Profile wallets, how up_import is sent,
// and how a blank UP Browser Extension's connect error is reported.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { LuksoConnector } from '@lukso/up-modal';

const PROFILE = '0x9a3DBCa554e9f6b9257aAa24010DA8377C57c17e';

const state = vi.hoisted(() => ({
  connected: true,
  connector: null as null | { id: string; type: string; name: string; getProvider: () => Promise<unknown> },
}));

vi.mock('wagmi', () => ({
  useAccount: () => ({
    address: state.connected ? PROFILE : undefined,
    isConnected: state.connected,
    isConnecting: false,
    chainId: state.connected ? 42 : undefined,
    connector: state.connected ? state.connector : undefined,
  }),
  useChainId: () => 42,
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useSendTransaction: () => ({ sendTransactionAsync: vi.fn() }),
  useSwitchChain: () => ({ switchChainAsync: vi.fn() }),
}));

import { WalletContextProvider, useWallet, connectErrorMessage } from './WalletContext';

const luksoConnector = { showSignInModal: vi.fn(), closeModal: vi.fn() } as unknown as LuksoConnector;
const rpcError = (code: number, message = 'error') => Object.assign(new Error(message), { code });

function render(connectError: unknown = null) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WalletContextProvider luksoConnector={luksoConnector} connectError={connectError}>
      {children}
    </WalletContextProvider>
  );
  return renderHook(() => useWallet(), { wrapper }).result;
}

function connectorWith(id: string, type: string, request: (args: { method: string; params?: unknown[] }) => Promise<unknown>) {
  return { id, type, name: id, getProvider: async () => ({ request }) };
}

beforeEach(() => {
  state.connected = true;
  state.connector = null;
});

describe('WalletContext: wallet kind', () => {
  it.each([
    ['cloud.universalprofile', 'injected', true, 'injected'],
    ['cloud.universalprofile.mobile', 'injected', true, 'injected'],
    ['dev.lukso.auth', 'injected', true, 'up-provider'],
    ['io.metamask', 'injected', false, 'injected'],
    ['walletConnect', 'walletConnect', false, 'walletconnect'],
  ])('%s → isUpWallet %s', (id, type, isUp, source) => {
    state.connector = connectorWith(id, type, vi.fn());
    const result = render();
    expect(result.current.isUpWallet).toBe(isUp);
    expect(result.current.walletSource).toBe(source);
  });
});

describe('WalletContext: requestUpImport', () => {
  it('sends up_import with exactly [profile] and returns the raw answer', async () => {
    const request = vi.fn().mockResolvedValue('0x0000000000000000000000000000000000000000');
    state.connector = connectorWith('cloud.universalprofile', 'injected', request);
    const result = render();
    // The raw answer is returned as is: validation is the caller's job (and rejects this one)
    await expect(result.current.requestUpImport(PROFILE)).resolves.toBe('0x0000000000000000000000000000000000000000');
    expect(request).toHaveBeenCalledWith({ method: 'up_import', params: [PROFILE] });
  });

  it('propagates wallet errors instead of swallowing them', async () => {
    state.connector = connectorWith('cloud.universalprofile', 'injected', vi.fn().mockRejectedValue(rpcError(4001)));
    const result = render();
    await expect(result.current.requestUpImport(PROFILE)).rejects.toMatchObject({ code: 4001 });
  });

  it('does not send up_import over WalletConnect', async () => {
    const request = vi.fn();
    state.connector = connectorWith('walletConnect', 'walletConnect', request);
    const result = render();
    await expect(result.current.requestUpImport(PROFILE)).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('WalletContext: connect errors', () => {
  it('points a blank extension to the "Create a new key" action', () => {
    state.connected = false;
    const result = render(rpcError(-32001, "You don't have any profiles."));
    expect(result.current.extensionHasNoProfile).toBe(true);
    expect(result.current.connectError).toMatch(/has no profile yet/);
    expect(result.current.connectError).toMatch(/Create a new key in the UP Browser Extension/);
    // kept apart from the general wallet error, which WalletConnector shows on every page
    expect(result.current.error).toBeNull();
  });

  it('forgets a connect error once a wallet is connected', () => {
    state.connector = connectorWith('cloud.universalprofile', 'injected', vi.fn());
    const result = render(rpcError(-32001, "You don't have any profiles."));
    expect(result.current.connectError).toBeNull();
    expect(result.current.extensionHasNoProfile).toBe(false);
  });

  it('maps other connect errors', () => {
    expect(connectErrorMessage(rpcError(4001))).toBe('The connection was rejected in the wallet.');
    expect(connectErrorMessage(new Error('boom'))).toBe('The wallet did not connect: boom');
    expect(connectErrorMessage(null)).toBeNull();
  });
});
