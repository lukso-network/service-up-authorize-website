/**
 * Controller Resolution
 *
 * How /target gets the controller address for an import, on every path:
 *
 * - UP Browser Extension without a connection (blank extension): make sure the
 *   extension is on the profile's network, call up_import, validate.
 * - Connected UP wallet (extension with a profile, UP! app browser, UP Provider):
 *   up_import only. When the wallet answers with an error, that error is shown;
 *   there is never a fallback to another address.
 * - Connected generic wallet (other injected wallets, WalletConnect): up_import
 *   when the wallet supports it, else the connected account (EOA fallback).
 *
 * A connected wallet must be on the profile's network before up_import and
 * before the EOA fallback; otherwise nothing is requested or used.
 *
 * Every result goes through validateControllerAddress.
 *
 * @module lib/controller/resolve
 */

import type { Address } from 'viem';
import type { NetworkId } from '@/constants/endpoints';
import {
  ensureWalletChain,
  extractControllerValue,
  requestUpImportRaw,
  upImportErrorFromWallet,
  UpImportError,
  WALLET_ERROR,
  errorCode,
  type Eip1193Provider,
} from '@/lib/wallet/upExtension';
import { validateControllerAddress, type ControllerRejection, type GetCode } from './validate';

// ============================================================================
// TYPES
// ============================================================================

export type ControllerSource = 'up_import' | 'eoa_fallback';

export type ControllerResolution =
  | { ok: true; controller: Address; source: ControllerSource }
  | {
      ok: false;
      message: string;
      /** 'wallet': the wallet failed or refused; 'validation': the address it gave was rejected */
      stage: 'wallet' | 'validation';
      reason?: ControllerRejection;
      /** The unvalidated candidate (set for validation failures, so an RPC failure can be re-checked without a new prompt) */
      candidate?: string;
      source?: ControllerSource;
    };

/** 'up': a Universal Profile wallet (no EOA fallback ever); 'eoa': a generic wallet. */
export type WalletKind = 'up' | 'eoa';

export const MESSAGE_NO_EXTENSION =
  'The UP Browser Extension was not found in this browser. Install it, set a password, then reload this page.';

// ============================================================================
// HELPERS
// ============================================================================

const walletFailure = (err: unknown, network: NetworkId): ControllerResolution => {
  const mapped = err instanceof UpImportError ? err : upImportErrorFromWallet(err, network);
  return { ok: false, stage: 'wallet', message: mapped.message };
};

/** Validate a candidate controller and wrap the result. Also used to re-check after an RPC failure. */
export async function validateCandidate(
  candidate: string,
  source: ControllerSource,
  profileAddress: Address,
  network: NetworkId,
  getCode?: GetCode
): Promise<ControllerResolution> {
  const check = await validateControllerAddress(candidate, { profileAddress, network, getCode });
  if (check.ok) return { ok: true, controller: check.address, source };
  return { ok: false, stage: 'validation', message: check.message, reason: check.reason, candidate, source };
}

// ============================================================================
// BLANK EXTENSION
// ============================================================================

/**
 * Create a new controller key in the UP Browser Extension for `profileAddress`
 * without any connection (no eth_requestAccounts).
 */
export async function createKeyWithExtension(args: {
  provider: Eip1193Provider | null;
  profileAddress: Address;
  network: NetworkId;
  getCode?: GetCode;
}): Promise<ControllerResolution> {
  const { provider, profileAddress, network, getCode } = args;
  if (!provider) return { ok: false, stage: 'wallet', message: MESSAGE_NO_EXTENSION };

  let candidate: string;
  try {
    await ensureWalletChain(provider, network);
    candidate = await requestUpImportRaw(provider, profileAddress, network);
  } catch (err) {
    return walletFailure(err, network);
  }
  return validateCandidate(candidate, 'up_import', profileAddress, network, getCode);
}

// ============================================================================
// CONNECTED WALLET
// ============================================================================

/**
 * Resolve the controller for a wallet connected through the connect modal.
 *
 * @param args.ensureNetwork - Makes sure the wallet really is on `network` (switching it when needed);
 *   rejects with a message for the user when it is not
 * @param args.requestUpImport - Sends up_import to the connected wallet and resolves its raw result;
 *   rejects with the wallet's error; resolves null when the wallet cannot be asked at all.
 */
export async function resolveConnectedController(args: {
  walletKind: WalletKind;
  profileAddress: Address;
  network: NetworkId;
  connectedAddress: Address | null;
  ensureNetwork: (network: NetworkId) => Promise<void>;
  requestUpImport: () => Promise<unknown>;
  getCode?: GetCode;
}): Promise<ControllerResolution> {
  const { walletKind, profileAddress, network, connectedAddress, ensureNetwork, requestUpImport, getCode } = args;

  try {
    await ensureNetwork(network);
  } catch (err) {
    return walletFailure(err, network);
  }

  let raw: unknown = null;
  let upImportError: unknown = null;
  try {
    raw = await requestUpImport();
  } catch (err) {
    upImportError = err;
  }

  // The wallet gave an answer: it is the controller, or nothing is.
  if (raw !== null && raw !== undefined) {
    let candidate: string;
    try {
      candidate = extractControllerValue(raw);
    } catch (err) {
      return walletFailure(err, network);
    }
    return validateCandidate(candidate, 'up_import', profileAddress, network, getCode);
  }

  if (walletKind === 'up') {
    // Never fall back for a Universal Profile wallet: its account is the profile (a contract).
    if (upImportError) return walletFailure(upImportError, network);
    return {
      ok: false,
      stage: 'wallet',
      message: 'Your wallet did not create a new key. Update the UP Browser Extension or the UP! app and try again.',
    };
  }

  // Generic wallet: a cancelled request is respected, otherwise up_import is simply not supported.
  if (upImportError && errorCode(upImportError) === WALLET_ERROR.USER_REJECTED) {
    return walletFailure(upImportError, network);
  }
  if (!connectedAddress) {
    return { ok: false, stage: 'wallet', message: 'Connect a wallet first.' };
  }
  // The network may have changed while up_import was pending. An account that is a contract
  // only on the wallet's other network would look like a key on the profile's network.
  try {
    await ensureNetwork(network);
  } catch (err) {
    return walletFailure(err, network);
  }
  return validateCandidate(connectedAddress, 'eoa_fallback', profileAddress, network, getCode);
}
