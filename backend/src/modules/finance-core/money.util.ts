/**
 * Exact money arithmetic for the accounting layer.
 *
 * Amounts are converted to integer minor units (1/100) held in BigInt, so adding or comparing them can never
 * suffer binary floating-point drift. Inputs with more than two decimals are rejected, not silently rounded:
 * silently rounding money would hide a data-entry or calculation error.
 * The database column is NUMERIC(15,2), so the largest accepted value is 9,999,999,999,999.99.
 */
import { BadRequestException } from '@nestjs/common';

const MAX_MINOR = 999_999_999_999_999n; // 15 digits => 13 integer digits + 2 decimals

export function toMinor(value: number | string | null | undefined, field = 'amount'): bigint {
  if (value === null || value === undefined || value === '') return 0n;

  let minor: bigint;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!/^-?\d+(\.\d{1,2})?$/.test(s)) {
      throw new BadRequestException(`${field} must be a number with at most two decimals`);
    }
    const negative = s.startsWith('-');
    const [whole, frac = ''] = s.replace('-', '').split('.');
    minor = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
    if (negative) minor = -minor;
  } else {
    if (!Number.isFinite(value)) throw new BadRequestException(`${field} must be a finite number`);
    const scaled = value * 100;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      throw new BadRequestException(`${field} must have at most two decimals`);
    }
    minor = BigInt(Math.round(scaled));
  }

  if (minor > MAX_MINOR || minor < -MAX_MINOR) {
    throw new BadRequestException(`${field} is too large`);
  }
  return minor;
}

/** Decimal string with exactly two decimals, safe to pass to a NUMERIC parameter. */
export function fromMinor(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function sumMinor(values: bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}
