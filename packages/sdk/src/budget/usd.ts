/**
 * Exact decimal arithmetic for budget amounts. No floating point anywhere: every USD amount is a
 * bigint count of 10^-18 dollars ("attodollars"). 18 places is the largest token precision in the
 * payment catalog, so an atomic amount of any token with at most 18 decimals converts exactly.
 *
 * `currency` on a grant is a label: budget tokens are USD stablecoins counted 1:1, so one whole
 * token is one dollar whatever its decimals.
 */

/** Fractional digits of the internal USD unit. */
export const USD_SCALE = 18;
const ONE = 10n ** BigInt(USD_SCALE);
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** True when `decimals` is an integer token precision this module converts exactly (0..18). */
export function isSupportedDecimals(decimals: unknown): decimals is number {
  return typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= USD_SCALE;
}

/**
 * Parse a non-negative decimal string such as "0.10" into attodollars. Rejects signs, exponents,
 * whitespace, and more than 18 fractional digits (which could not be held exactly).
 */
export function parseUsd(value: string): bigint {
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw new Error(`not a non-negative decimal string: ${JSON.stringify(value)}`);
  const [whole, frac = ''] = value.split('.');
  const digits = frac;
  if (digits.length > USD_SCALE) throw new Error(`more than ${USD_SCALE} decimal places: ${value}`);
  return BigInt(whole) * ONE + BigInt(digits.padEnd(USD_SCALE, '0') || '0');
}

/** Format attodollars as a decimal string with at least two places: 60000000000000000n → "0.06". */
export function formatUsd(atto: bigint): string {
  const negative = atto < 0n;
  const abs = negative ? -atto : atto;
  const whole = abs / ONE;
  let frac = (abs % ONE).toString().padStart(USD_SCALE, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/** Atomic token amount → attodollars, exactly. Throws on unsupported decimals. */
export function atomicToAtto(amountAtomic: bigint | string, decimals: number): bigint {
  if (!isSupportedDecimals(decimals)) throw new Error(`unsupported token decimals: ${String(decimals)}`);
  const amount = typeof amountAtomic === 'bigint' ? amountAtomic : parseAtomic(amountAtomic);
  if (amount < 0n) throw new Error('amount must not be negative');
  return amount * 10n ** BigInt(USD_SCALE - decimals);
}

/**
 * The dollar value of an atomic token amount, as an exact decimal string:
 * `toUsd(40000n, 6)` and `toUsd(40000000000000000n, 18)` are both "0.04".
 */
export function toUsd(amountAtomic: bigint | string, decimals: number): string {
  return formatUsd(atomicToAtto(amountAtomic, decimals));
}

function parseAtomic(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`not an atomic integer amount: ${JSON.stringify(value)}`);
  return BigInt(value);
}
