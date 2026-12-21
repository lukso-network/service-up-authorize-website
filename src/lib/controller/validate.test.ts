import { describe, it, expect, vi } from 'vitest';
import { getAddress, zeroAddress } from 'viem';
import { checkControllerFormat, validateControllerAddress, CONTROLLER_MESSAGES } from './validate';

const PROFILE = getAddress('0x9a3dbca554e9f6b9257aaa24010da8377c57c17e');
const EOA = getAddress('0x5e1c0de0f9b12c2c3ab5a9c1f1b7d0d2a6e4b3c1');

const noCode = vi.fn().mockResolvedValue(undefined);
const validate = (value: unknown, getCode = noCode) =>
  validateControllerAddress(value, { profileAddress: PROFILE, network: 'mainnet', getCode });

describe('validateControllerAddress', () => {
  it('accepts a valid EOA and returns it checksummed', async () => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    const result = await validate(EOA.toLowerCase(), getCode);
    expect(result).toEqual({ ok: true, address: EOA });
    expect(getCode).toHaveBeenCalledWith(EOA, 'mainnet');
  });

  it('accepts an address whose code reads as "0x"', async () => {
    expect((await validate(EOA, vi.fn().mockResolvedValue('0x'))).ok).toBe(true);
  });

  it('rejects the zero address without a network call', async () => {
    const getCode = vi.fn();
    const result = await validate(zeroAddress, getCode);
    expect(result).toEqual({ ok: false, reason: 'zero', message: CONTROLLER_MESSAGES.zero });
    expect(getCode).not.toHaveBeenCalled();
  });

  it.each([
    ['empty string', ''],
    ['no 0x prefix', '5e1c0de0f9b12c2c3ab5a9c1f1b7d0d2a6e4b3c1'],
    ['too short', '0x1234'],
    ['too long', `${EOA}00`],
    ['not hex', '0xzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'],
    ['32-byte value', `0x${'11'.repeat(32)}`],
    ['bad checksum', `0x${EOA.slice(2).replace(/[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))}`],
    ['an object', { controllerAddress: EOA }],
    ['null', null],
    ['a number', 1234],
  ])('rejects malformed input: %s', async (_label, value) => {
    const getCode = vi.fn();
    const result = await validate(value, getCode);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('invalid');
    expect(getCode).not.toHaveBeenCalled();
  });

  it('rejects the profile address itself (any casing)', async () => {
    const result = await validate(PROFILE.toLowerCase());
    expect(result).toMatchObject({ ok: false, reason: 'profile' });
  });

  it('rejects a contract address', async () => {
    const result = await validate(EOA, vi.fn().mockResolvedValue('0x6080604052'));
    expect(result).toMatchObject({ ok: false, reason: 'contract' });
  });

  it('blocks (never accepts) when the contract check fails', async () => {
    const result = await validate(EOA, vi.fn().mockRejectedValue(new Error('fetch failed')));
    expect(result).toEqual({ ok: false, reason: 'unchecked', message: CONTROLLER_MESSAGES.unchecked });
  });

  it('reads code on the profile network, not a default chain', async () => {
    const getCode = vi.fn().mockResolvedValue(undefined);
    await validateControllerAddress(EOA, { profileAddress: PROFILE, network: 'testnet', getCode });
    expect(getCode).toHaveBeenCalledWith(EOA, 'testnet');
  });
});

describe('checkControllerFormat', () => {
  it('checks format and zero without a profile', () => {
    expect(checkControllerFormat(` ${EOA} `)).toEqual({ ok: true, address: EOA });
    expect(checkControllerFormat(zeroAddress)).toMatchObject({ ok: false, reason: 'zero' });
    expect(checkControllerFormat('0x123')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('checks the profile when given', () => {
    expect(checkControllerFormat(PROFILE, PROFILE)).toMatchObject({ ok: false, reason: 'profile' });
  });
});
