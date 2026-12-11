/**
 * Money helpers. Amounts travel through the API as JSON numbers (AOA), but are
 * never added/subtracted as floats here: they are converted to exact strings
 * with 2 decimals and all arithmetic happens in Postgres `numeric`.
 */

export const MAX_AMOUNT = 10_000_000;

/** Converts an AOA amount to integer cents, or null if it is not a valid positive amount with ≤ 2 decimals. */
export function toCents(amount: number): number | null {
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return null;
  const cents = Math.round(amount * 100);
  if (Math.abs(cents - amount * 100) > 1e-6) return null; // more than 2 decimal places
  return cents;
}

export function centsToString(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Parses a positive amount into the exact string Postgres will receive, or null if invalid. */
export function toMoneyString(amount: number): string | null {
  const cents = toCents(amount);
  return cents == null ? null : centsToString(cents);
}

function readCommissionRate(): number {
  const raw = process.env["COMMISSION_RATE"] ?? "0.015";
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) {
    throw new Error(`Invalid COMMISSION_RATE: "${raw}" (expected a number in [0, 1))`);
  }
  return rate;
}

export const COMMISSION_RATE = readCommissionRate();

/** Platform commission on a ride payment, rounded up to the whole kwanza (same rule the app used). */
export function commissionCents(amountCents: number, rate = COMMISSION_RATE): number {
  return Math.ceil((amountCents * rate) / 100) * 100;
}
