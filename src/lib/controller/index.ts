/**
 * Controller Address Utilities
 *
 * The controller is the key (an EOA) that will control the Universal Profile.
 * It is NEVER the profile itself, the zero address or a contract.
 *
 * - validate.ts: the one validator every controller address goes through
 * - resolve.ts: how /target obtains the controller (up_import, EOA fallback)
 *
 * @module lib/controller
 */

export * from './validate';
export * from './resolve';
