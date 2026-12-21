/**
 * UP Browser Extension helpers (no React).
 *
 * A freshly installed UP Browser Extension without a profile rejects
 * eth_requestAccounts ("You don't have any profiles.", -32001), so it cannot
 * connect through @lukso/up-modal. It does answer up_import though: it shows an
 * import prompt, creates a new controller key and returns its address. These
 * helpers talk to the extension's EIP-1193 provider directly for that case.
 *
 * @module lib/wallet/upExtension
 */

import type { Address } from 'viem';
import { CHAIN_IDS, type NetworkId } from '@/constants/endpoints';
import { chainLabel } from '@/lib/utils/chains';

// ============================================================================
// TYPES & CONSTANTS
// ============================================================================

export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] | Record<string, unknown> }): Promise<unknown>;
}

/** EIP-6963 rdns of the UP Browser Extension (same as @lukso/up-modal's UP_EXTENSION_ID). */
export const UP_EXTENSION_RDNS = 'cloud.universalprofile';
/** EIP-6963 rdns of the UP! app's in-app browser. */
export const UP_APP_BROWSER_RDNS = 'cloud.universalprofile.mobile';
/** EIP-6963 rdns / wagmi connector id of the UP Provider (mini-app in an iframe). */
export const UP_PROVIDER_RDNS = 'dev.lukso.auth';

/** Owner rule: install links go to universalprofile.app. */
export const UP_EXTENSION_INSTALL_URL = 'https://universalprofile.app';

export const WALLET_ERROR = {
  USER_REJECTED: 4001,
  UNSUPPORTED_METHOD: 4200,
  RESOURCE_NOT_FOUND: -32001,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
} as const;

export type UpImportErrorKind = 'rejected' | 'not-a-profile' | 'internal' | 'wrong-network' | 'no-result' | 'other';

export class UpImportError extends Error {
  override name = 'UpImportError';
  constructor(
    message: string,
    readonly kind: UpImportErrorKind,
    readonly code?: number
  ) {
    super(message);
  }
}

// ============================================================================
// ERRORS
// ============================================================================

/** The EIP-1193 error code, also when a library wraps it (`cause`, `data.originalError`). */
export function errorCode(e: unknown, depth = 0): number | undefined {
  if (!e || typeof e !== 'object' || depth > 5) return undefined;
  const x = e as { code?: unknown; data?: { originalError?: { code?: unknown } }; cause?: unknown };
  if (typeof x.data?.originalError?.code === 'number') return x.data.originalError.code;
  if (typeof x.code === 'number') return x.code;
  if (x.cause) return errorCode(x.cause, depth + 1);
  return undefined;
}

function errorText(e: unknown, depth = 0): string {
  if (!e || depth > 5) return '';
  if (typeof e === 'string') return e;
  if (typeof e !== 'object') return String(e);
  const x = e as { message?: unknown; shortMessage?: unknown; details?: unknown; cause?: unknown };
  return [x.message, x.shortMessage, x.details]
    .filter((v): v is string => typeof v === 'string')
    .concat(x.cause ? [errorText(x.cause, depth + 1)] : [])
    .join(' ');
}

/** True for the error a UP Browser Extension without any profile gives on connect (eth_requestAccounts). */
export function isNoProfilesError(e: unknown): boolean {
  return errorCode(e) === WALLET_ERROR.RESOURCE_NOT_FOUND || /don.?t have any profiles/i.test(errorText(e));
}

/** Plain-English message for an error from up_import (the wallet answered with an error). */
export function upImportErrorFromWallet(e: unknown, network: NetworkId): UpImportError {
  const code = errorCode(e);
  const networkName = chainLabel(CHAIN_IDS[network]);
  switch (code) {
    case WALLET_ERROR.USER_REJECTED:
      return new UpImportError(
        'The request was cancelled in the extension. If the extension said this profile is already imported, ' +
          'it already has a key for it; otherwise try again and confirm the import.',
        'rejected',
        code
      );
    case WALLET_ERROR.INVALID_PARAMS:
      return new UpImportError(
        `The extension did not accept this profile: it is not a Universal Profile on ${networkName}. ` +
          'Check that you picked the right profile and network.',
        'not-a-profile',
        code
      );
    case WALLET_ERROR.INTERNAL:
      return new UpImportError('The extension had an internal error while creating the key. Please try again.', 'internal', code);
    case WALLET_ERROR.UNSUPPORTED_METHOD:
    case WALLET_ERROR.METHOD_NOT_FOUND:
      return new UpImportError(
        'This wallet cannot create a key for an existing profile. Update the UP Browser Extension and try again.',
        'other',
        code
      );
    default: {
      const detail = errorText(e).trim();
      return new UpImportError(
        `The wallet could not create a new key${detail ? `: ${detail}` : '.'} Please try again.`,
        'other',
        code
      );
    }
  }
}

// ============================================================================
// DISCOVERY
// ============================================================================

interface Eip6963Detail {
  info?: { rdns?: unknown };
  provider?: unknown;
}

function asProvider(p: unknown): Eip1193Provider | null {
  return p && typeof p === 'object' && typeof (p as { request?: unknown }).request === 'function'
    ? (p as Eip1193Provider)
    : null;
}

type DiscoveryWindow = Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'> & { lukso?: unknown };

/**
 * Find the UP Browser Extension's provider: EIP-6963 announcement with rdns
 * `cloud.universalprofile`, else `window.lukso`. Never `window.ethereum`
 * (another wallet may own it). Resolves null when nothing answers in time.
 */
export function findUpExtensionProvider(
  win: DiscoveryWindow | undefined = typeof window === 'undefined' ? undefined : window,
  timeoutMs = 400
): Promise<Eip1193Provider | null> {
  if (!win) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (p: Eip1193Provider | null) => {
      if (done) return;
      done = true;
      win.removeEventListener('eip6963:announceProvider', onAnnounce);
      clearTimeout(timer);
      resolve(p);
    };
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<Eip6963Detail>).detail;
      if (detail?.info?.rdns !== UP_EXTENSION_RDNS) return;
      const provider = asProvider(detail.provider);
      if (provider) finish(provider);
    };
    const timer = setTimeout(() => finish(asProvider(win.lukso)), timeoutMs);
    win.addEventListener('eip6963:announceProvider', onAnnounce);
    win.dispatchEvent(new Event('eip6963:requestProvider'));
  });
}

// ============================================================================
// CHAIN
// ============================================================================

/** eth_chainId as a number (hex string from the extension, a number from some providers). */
export async function readWalletChainId(provider: Eip1193Provider): Promise<number> {
  const r = await provider.request({ method: 'eth_chainId', params: [] });
  const id = typeof r === 'number' ? r : typeof r === 'string' && /^0x[0-9a-fA-F]+$/.test(r) ? Number(BigInt(r)) : NaN;
  if (Number.isSafeInteger(id) && id > 0) return id;
  throw new Error(`The wallet returned an invalid chain id: ${String(r)}`);
}

/** How often and how long to re-read the chain after the wallet accepted a switch. */
const CHAIN_POLL_INTERVAL_MS = 250;
const CHAIN_POLL_TIMEOUT_MS = 5000;

/** The `wrong-network` error: names the wallet's chain and asks the user to switch it to `network`. */
export function wrongNetworkError(
  walletChainId: number | null,
  network: NetworkId,
  wallet: 'extension' | 'wallet' = 'extension'
): UpImportError {
  const [name, target] =
    wallet === 'extension' ? ['Your UP Browser Extension', 'the extension'] : ['Your wallet', 'your wallet'];
  return new UpImportError(
    `${name} is on ${chainLabel(walletChainId)}. Switch ${target} to ${chainLabel(CHAIN_IDS[network])} and try again.`,
    'wrong-network'
  );
}

/**
 * Make sure the wallet is on the profile's network before up_import
 * (the extension checks the profile on its current network). Switches when
 * needed and waits until the wallet reports the new chain: the extension
 * answers the switch request before it has changed the network. Throws a
 * `wrong-network` UpImportError telling the user to switch manually otherwise.
 */
export async function ensureWalletChain(
  provider: Eip1193Provider,
  network: NetworkId,
  wallet: 'extension' | 'wallet' = 'extension'
): Promise<void> {
  const wanted = CHAIN_IDS[network];
  const fail = (now: number | null) => wrongNetworkError(now, network, wallet);
  let before: number;
  try {
    before = await readWalletChainId(provider);
  } catch {
    throw fail(null);
  }
  if (before === wanted) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${wanted.toString(16)}` }] });
  } catch {
    throw fail(before);
  }
  const deadline = Date.now() + CHAIN_POLL_TIMEOUT_MS;
  for (;;) {
    let now: number | null = null;
    try {
      now = await readWalletChainId(provider);
    } catch {
      // read again until the deadline, then reported as unknown
    }
    if (now === wanted) return;
    if (Date.now() >= deadline) throw fail(now);
    await new Promise((resolve) => setTimeout(resolve, CHAIN_POLL_INTERVAL_MS));
  }
}

// ============================================================================
// UP_IMPORT
// ============================================================================

/**
 * Call up_import with exactly `[profileAddress]` and return the raw value the
 * wallet gave as controller (a string, or `{ controllerAddress }`). The value is
 * NOT validated here: always pass it through validateControllerAddress.
 * Wallet errors are mapped to an UpImportError with a plain-English message.
 */
export async function requestUpImportRaw(
  provider: Eip1193Provider,
  profileAddress: Address,
  network: NetworkId
): Promise<string> {
  let result: unknown;
  try {
    result = await provider.request({ method: 'up_import', params: [profileAddress] });
  } catch (e) {
    throw upImportErrorFromWallet(e, network);
  }
  return extractControllerValue(result);
}

/** The controller value of an up_import result; throws a `no-result` UpImportError when there is none. */
export function extractControllerValue(result: unknown): string {
  if (typeof result === 'string' && result.trim()) return result.trim();
  if (result && typeof result === 'object') {
    const value = (result as { controllerAddress?: unknown }).controllerAddress;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  throw new UpImportError('The wallet did not return a new key address. Please try again.', 'no-result');
}
