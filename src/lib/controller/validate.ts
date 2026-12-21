/**
 * Controller Address Validation
 *
 * The one check every controller address goes through before an authorization
 * package or link is built or used: the up_import result, the EOA fallback,
 * /authorize links and /authorize manual entry.
 *
 * A controller must be a 20-byte address that is not the zero address, not the
 * profile itself and has no code on the profile's network. When the code could
 * not be read, the address is NOT accepted: the user is asked to retry.
 *
 * @module lib/controller/validate
 */

import { createPublicClient, getAddress, http, isAddress, zeroAddress, type Address } from 'viem';
import { lukso, luksoTestnet } from '@/lib/utils/chains';
import type { NetworkId } from '@/constants/endpoints';

// ============================================================================
// TYPES
// ============================================================================

export type ControllerRejection = 'invalid' | 'zero' | 'profile' | 'contract' | 'unchecked';

export type ControllerCheck =
  | { ok: true; address: Address }
  | { ok: false; reason: ControllerRejection; message: string };

/** Reads the code at an address on the given network (viem's getCode). */
export type GetCode = (address: Address, network: NetworkId) => Promise<string | undefined>;

// ============================================================================
// MESSAGES
// ============================================================================

export const CONTROLLER_MESSAGES: Record<ControllerRejection, string> = {
  invalid: 'This is not a valid controller address. It must be 0x followed by 40 hex characters; check for typos.',
  zero: 'The controller address is the zero address (0x000…000). This is never a valid key.',
  profile: 'The controller address is the profile address itself. A profile cannot be its own key.',
  contract:
    'The controller address is a smart contract on this network, not a key. ' +
    'Create a new key in the UP Browser Extension instead.',
  unchecked: 'Could not check the controller address on the network. Check your connection and try again.',
};

const reject = (reason: ControllerRejection): ControllerCheck => ({ ok: false, reason, message: CONTROLLER_MESSAGES[reason] });

// ============================================================================
// VALIDATION
// ============================================================================

/**
 * The checks that need no network: format, zero address and (when known) the profile.
 * Returns the checksummed address when they pass.
 */
export function checkControllerFormat(value: unknown, profileAddress?: string | null): ControllerCheck {
  if (typeof value !== 'string') return reject('invalid');
  const trimmed = value.trim();
  // Strict: a mixed-case address must carry a correct checksum (catches typos); all-lowercase is fine
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed) || !isAddress(trimmed)) return reject('invalid');
  const address = getAddress(trimmed);
  if (address === zeroAddress) return reject('zero');
  if (profileAddress && profileAddress.toLowerCase() === address.toLowerCase()) return reject('profile');
  return { ok: true, address };
}

/** Default code reader: a public client for the profile's network (never the wallet's chain). */
export const defaultGetCode: GetCode = (address, network) => {
  const chain = network === 'mainnet' ? lukso : luksoTestnet;
  return createPublicClient({ chain, transport: http() }).getCode({ address });
};

/**
 * Full controller validation. Use the returned (checksummed) address, never the input.
 *
 * @param value - The candidate controller address (any value, e.g. an up_import result)
 * @param options.profileAddress - The profile the controller is for
 * @param options.network - The profile's network; the contract check reads code there
 * @param options.getCode - Code reader (injected in tests)
 */
export async function validateControllerAddress(
  value: unknown,
  options: { profileAddress: string; network: NetworkId; getCode?: GetCode }
): Promise<ControllerCheck> {
  const format = checkControllerFormat(value, options.profileAddress);
  if (!format.ok) return format;

  let code: string | undefined;
  try {
    code = await (options.getCode ?? defaultGetCode)(format.address, options.network);
  } catch (err) {
    console.error('[Controller] Could not read code at controller address:', err);
    return reject('unchecked');
  }
  if (code !== undefined && code !== null && code !== '0x' && code !== '') return reject('contract');
  return format;
}
