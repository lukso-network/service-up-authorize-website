'use client';

/**
 * Wallet Context
 *
 * Provides unified wallet connection state across the application.
 * Uses @lukso/up-modal for all connection types including UP Provider (iframe).
 * UP Provider is handled internally by up-modal via embeddedWallet config.
 *
 * @module contexts/WalletContext
 */

import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useAccount, useChainId, useDisconnect as useWagmiDisconnect, useSendTransaction, useSwitchChain } from 'wagmi';
import { createPublicClient, http, type PublicClient } from 'viem';
import { chainLabel, lukso, luksoTestnet } from '@/lib/utils/chains';
import { CHAIN_IDS, getNetworkFromChainId, type NetworkId } from '@/constants/endpoints';
import { createLogger, logAppStartup } from '@/lib/utils/debug';
import type { LuksoConnector } from '@lukso/up-modal';
import {
  UP_APP_BROWSER_RDNS,
  UP_EXTENSION_RDNS,
  UP_PROVIDER_RDNS,
  WALLET_ERROR,
  ensureWalletChain,
  errorCode,
  isNoProfilesError,
  wrongNetworkError,
  type Eip1193Provider,
} from '@/lib/wallet/upExtension';

// ============================================================================
// DEBUG LOGGING
// ============================================================================

const logger = createLogger('[WalletContext]');

if (typeof window !== 'undefined') {
  logAppStartup();
}

// ============================================================================
// TYPES
// ============================================================================

export type WalletSource = 'up-provider' | 'injected' | 'walletconnect' | null;

// ============================================================================
// CONTEXT TYPES
// ============================================================================

interface WalletContextState {
  isConnected: boolean;
  isConnecting: boolean;
  address: `0x${string}` | null;
  contextAddress: `0x${string}` | null;
  chainId: number | null;
  /** Chain the connected wallet actually reports (null when unknown). Use this for safety checks. */
  walletChainId: number | null;
  network: NetworkId | null;
  error: string | null;
  walletSource: WalletSource;
  isInMiniAppContext: boolean;
  isProviderReady: boolean;
  /**
   * True for Universal Profile wallets (UP Browser Extension, UP! app browser, UP Provider).
   * Their account is the profile (a contract), so it is never used as a controller.
   */
  isUpWallet: boolean;
  /** Why the last connect attempt through the connect modal failed (plain English), or null. */
  connectError: string | null;
  /** The last connect attempt failed because the UP Browser Extension has no profile yet (-32001). */
  extensionHasNoProfile: boolean;
  publicClient: PublicClient | null;
}

interface WalletContextActions {
  connect: () => Promise<void>;
  disconnect: () => void;
  sendTransaction: (params: {
    to: `0x${string}`;
    data: `0x${string}`;
    value?: bigint;
    /**
     * Chain the transaction must be sent on. When given, the wallet must already be on it:
     * nothing is switched and nothing is sent otherwise.
     */
    chainId?: number;
  }) => Promise<`0x${string}` | null>;
  /**
   * Make sure the connected wallet really is on `network` (its own eth_chainId, not `network` above, which
   * only knows the configured chains). Asks the wallet to switch when needed; rejects with a "switch your
   * wallet" error when it is still on another network.
   */
  ensureWalletNetwork: (network: NetworkId) => Promise<void>;
  /**
   * Send up_import([profileAddress]) to the connected wallet. Resolves the wallet's raw, unvalidated
   * answer (validate it with validateControllerAddress); rejects with the wallet's error; resolves null
   * when the connected wallet cannot be asked (nothing connected, WalletConnect).
   */
  requestUpImport: (profileAddress: `0x${string}`) => Promise<unknown>;
}

type WalletContextValue = WalletContextState & WalletContextActions;

// ============================================================================
// CONTEXT
// ============================================================================

const WalletContext = createContext<WalletContextValue | null>(null);

// ============================================================================
// HELPERS
// ============================================================================

function isInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function createClientForChain(chainId: number): PublicClient {
  const chain = chainId === 42 ? lukso : luksoTestnet;
  return createPublicClient({ chain, transport: http() });
}

function subscribeToClientSnapshot() {
  return () => undefined;
}

function getClientMountedSnapshot() {
  return true;
}

function getServerMountedSnapshot() {
  return false;
}

function getClientMiniAppSnapshot() {
  return isInIframe();
}

/** Text for an error the connect modal reported (on-error). */
export function connectErrorMessage(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  if (isNoProfilesError(error)) {
    return 'Your UP Browser Extension has no profile yet, so it cannot connect. ' +
      'Use "Create a new key in the UP Browser Extension" instead.';
  }
  if (errorCode(error) === WALLET_ERROR.USER_REJECTED) return 'The connection was rejected in the wallet.';
  const short =
    typeof error === 'object' && 'shortMessage' in error && typeof (error as { shortMessage: unknown }).shortMessage === 'string'
      ? (error as { shortMessage: string }).shortMessage
      : error instanceof Error
        ? error.message
        : null;
  return short ? `The wallet did not connect: ${short}` : 'The wallet did not connect.';
}

const UP_WALLET_CONNECTOR_IDS = new Set([UP_EXTENSION_RDNS, UP_APP_BROWSER_RDNS, UP_PROVIDER_RDNS, 'up-provider']);

// ============================================================================
// PROVIDER COMPONENT
// ============================================================================

interface WalletContextProviderProps {
  children: ReactNode;
  luksoConnector: LuksoConnector;
  /** The last error the connect modal reported (on-error), if any */
  connectError?: unknown;
  /** Forget connectError (on a new connect attempt or a successful connection) */
  onClearConnectError?: () => void;
}

export function WalletContextProvider({ children, luksoConnector, connectError = null, onClearConnectError }: WalletContextProviderProps) {
  // Wagmi state (from up-modal's wagmi config)
  const {
    address: wagmiAddress,
    isConnected: wagmiConnected,
    isConnecting: wagmiConnecting,
    chainId: wagmiAccountChainId,
    connector: wagmiConnector,
  } = useAccount();
  const wagmiChainId = useChainId();
  const { disconnect: wagmiDisconnect } = useWagmiDisconnect();
  const { sendTransactionAsync } = useSendTransaction();
  const { switchChainAsync } = useSwitchChain();

  // General state
  const [error, setError] = useState<string | null>(null);
  const initialized = useSyncExternalStore(
    subscribeToClientSnapshot,
    getClientMountedSnapshot,
    getServerMountedSnapshot
  );
  const inMiniAppContext = useSyncExternalStore(
    subscribeToClientSnapshot,
    getClientMiniAppSnapshot,
    getServerMountedSnapshot
  );

  // Track explicit disconnects to prevent auto-reconnection
  const manuallyDisconnected = useRef(false);

  // ========================================================================
  // WAGMI STATE SYNC
  // ========================================================================

  useEffect(() => {
    if (wagmiConnected && wagmiAddress) {
      if (manuallyDisconnected.current) {
        logger.log('Wagmi auto-reconnected but user manually disconnected — forcing disconnect');
        wagmiDisconnect();
        return;
      }
      logger.log('Wagmi connected:', wagmiAddress);
      onClearConnectError?.();
    }
  }, [wagmiConnected, wagmiAddress, wagmiDisconnect, onClearConnectError]);

  // ========================================================================
  // COMPUTED STATE
  // ========================================================================

  const isConnected = wagmiConnected;
  const isConnecting = wagmiConnecting;
  const address = wagmiAddress || null;
  const chainId = wagmiChainId || null;
  const walletChainId = wagmiConnected && wagmiAccountChainId !== undefined ? wagmiAccountChainId : null;
  const network = chainId ? getNetworkFromChainId(chainId) : null;
  const isProviderReady = wagmiConnected;
  const publicClient = useMemo<PublicClient | null>(() => {
    if (!wagmiConnected || !wagmiAddress) return null;
    return createClientForChain(wagmiChainId);
  }, [wagmiConnected, wagmiAddress, wagmiChainId]);

  const walletSource = useMemo<WalletSource>(() => {
    if (!wagmiConnected || !wagmiConnector) return null;
    if (wagmiConnector.id === UP_PROVIDER_RDNS || wagmiConnector.id === 'up-provider') return 'up-provider';
    if (wagmiConnector.type === 'walletConnect') return 'walletconnect';
    return 'injected';
  }, [wagmiConnected, wagmiConnector]);

  const isUpWallet = useMemo<boolean>(() => {
    if (!wagmiConnected || !wagmiConnector) return false;
    if (walletSource === 'walletconnect') return false;
    // In a mini-app iframe the injected provider is the host's UP Provider
    return UP_WALLET_CONNECTOR_IDS.has(wagmiConnector.id) || inMiniAppContext;
  }, [wagmiConnected, wagmiConnector, walletSource, inMiniAppContext]);

  const connectErrorText = wagmiConnected ? null : connectErrorMessage(connectError);
  const extensionHasNoProfile = !wagmiConnected && connectError !== null && isNoProfilesError(connectError);

  const contextAddress = useMemo<`0x${string}` | null>(() => {
    // In mini-app context, the wagmi connector may expose contextAccounts
    // For now, return null — up-modal manages this internally
    return null;
  }, []);

  // ========================================================================
  // ACTIONS
  // ========================================================================

  const connect = useCallback(async () => {
    logger.log('=== CONNECT CALLED ===');
    manuallyDisconnected.current = false;
    setError(null);
    onClearConnectError?.();

    // up-modal handles all connection types including UP Provider in iframe
    logger.log('Opening UP Modal');
    luksoConnector.showSignInModal();
  }, [luksoConnector, onClearConnectError]);

  const disconnect = useCallback(() => {
    logger.log('=== DISCONNECT ===');
    manuallyDisconnected.current = true;

    wagmiDisconnect();
    luksoConnector.closeModal();
    setError(null);
    onClearConnectError?.();

    logger.success('Disconnected');
  }, [wagmiDisconnect, luksoConnector, onClearConnectError]);

  const sendTransaction = useCallback(async (params: {
    to: `0x${string}`;
    data: `0x${string}`;
    value?: bigint;
    chainId?: number;
  }): Promise<`0x${string}` | null> => {
    if (!isConnected || !address) {
      logger.error('sendTransaction called but not connected');
      setError('Not connected');
      return null;
    }

    // A required chain is never switched to: the wallet must already be on it.
    if (params.chainId !== undefined) {
      if (wagmiAccountChainId !== params.chainId) {
        const message =
          `Your wallet is on ${chainLabel(wagmiAccountChainId)}, but this transaction is for ${chainLabel(params.chainId)}. ` +
          `Switch your wallet to ${chainLabel(params.chainId)} and try again. Nothing was sent.`;
        logger.error('Refusing to send on the wrong chain:', { wallet: wagmiAccountChainId, required: params.chainId });
        setError(message);
        return null;
      }
      try {
        return await sendTransactionAsync({
          chainId: params.chainId,
          to: params.to,
          data: params.data,
          value: params.value,
        });
      } catch (err) {
        logger.error('Transaction failed:', err);
        setError(err instanceof Error ? err.message : 'Transaction failed');
        return null;
      }
    }

    try {
      const targetChainId = chainId ?? 42;
      const actualWalletChain = wagmiAccountChainId ?? wagmiChainId;
      if (actualWalletChain !== targetChainId) {
        logger.log('Switching wallet chain from', actualWalletChain, 'to', targetChainId);
        await switchChainAsync({ chainId: targetChainId });
      }
      const hash = await sendTransactionAsync({
        chainId: targetChainId,
        to: params.to,
        data: params.data,
        value: params.value,
      });
      return hash;
    } catch (err) {
      logger.error('Transaction failed:', err);
      setError(err instanceof Error ? err.message : 'Transaction failed');
      return null;
    }
  }, [isConnected, address, sendTransactionAsync, chainId, wagmiAccountChainId, wagmiChainId, switchChainAsync]);

  /** The connected wallet's raw EIP-1193 provider, or null when it has none. */
  const getConnectorProvider = useCallback(async (): Promise<Eip1193Provider | null> => {
    if (!wagmiConnector) return null;
    try {
      const provider = (await wagmiConnector.getProvider()) as Eip1193Provider | undefined;
      return provider && typeof provider.request === 'function' ? provider : null;
    } catch (err) {
      logger.warn('Failed to get provider from connector:', err);
      return null;
    }
  }, [wagmiConnector]);

  const ensureWalletNetwork = useCallback(async (required: NetworkId): Promise<void> => {
    const provider = await getConnectorProvider();
    if (provider) return ensureWalletChain(provider, required, 'wallet');
    // Nothing to ask: only the chain the account reported counts
    if (walletChainId !== CHAIN_IDS[required]) throw wrongNetworkError(walletChainId, required, 'wallet');
  }, [getConnectorProvider, walletChainId]);

  /**
   * Request up_import — asks the wallet to provide a controller address.
   * Gets the raw provider from the wagmi connector.
   */
  const requestUpImport = useCallback(async (
    profileAddress: `0x${string}`
  ): Promise<unknown> => {
    logger.log('=== UP_IMPORT ===', { profileAddress, walletSource });

    if (walletSource === 'walletconnect') {
      // A method the WalletConnect session did not approve goes to the public RPC, not to the wallet
      logger.log('WalletConnect does not support up_import');
      return null;
    }
    if (!wagmiConnector) {
      logger.log('up_import: no connected wallet');
      return null;
    }

    const provider = await getConnectorProvider();
    if (!provider) return null;

    // Errors from the wallet propagate: the caller shows them and never falls back for a UP wallet
    const result = await provider.request({ method: 'up_import', params: [profileAddress] });
    logger.log(`up_import answered (${wagmiConnector.name}):`, result);
    return result;
  }, [walletSource, wagmiConnector, getConnectorProvider]);

  // ========================================================================
  // DEBUG LOGGING
  // ========================================================================

  useEffect(() => {
    logger.log('State:', {
      isConnected,
      isConnecting,
      address,
      isProviderReady,
      walletSource,
      chainId,
      network,
      error,
    });
  }, [isConnected, isConnecting, address, isProviderReady, walletSource, chainId, network, error]);

  // ========================================================================
  // RENDER
  // ========================================================================

  const value: WalletContextValue = {
    isConnected,
    isConnecting,
    address,
    contextAddress,
    chainId,
    walletChainId,
    network,
    error,
    connectError: connectErrorText,
    walletSource,
    isInMiniAppContext: inMiniAppContext,
    isProviderReady,
    isUpWallet,
    extensionHasNoProfile,
    publicClient,
    connect,
    disconnect,
    sendTransaction,
    ensureWalletNetwork,
    requestUpImport,
  };

  if (!initialized) {
    return null;
  }

  return (
    <WalletContext.Provider value={value}>
      {children}
    </WalletContext.Provider>
  );
}

// ============================================================================
// HOOK
// ============================================================================

export function useWallet() {
  const context = useContext(WalletContext);
  if (!context) {
    throw new Error('useWallet must be used within WalletContextProvider');
  }
  return context;
}
