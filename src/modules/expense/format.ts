import type { Prisma } from '@prisma/client';

const fmt = new Intl.NumberFormat('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** `USD 1,200.00` (display only). */
export function formatMoney(amount: Prisma.Decimal | string | number, currency = 'LKR'): string {
  return `${currency} ${fmt.format(Number(amount.toString()))}`;
}

/** `LKR 12,345.00` (display only). */
export function formatLkr(amount: Prisma.Decimal | string | number): string {
  return formatMoney(amount, 'LKR');
}

/** `USD 1,200.00 (≈ LKR 360,000.00)` for foreign amounts, else `LKR 12,345.00`. */
export function formatWithLkr(e: {
  amount: Prisma.Decimal;
  currency: string;
  amountLkr: Prisma.Decimal;
}): string {
  return e.currency === 'LKR'
    ? formatLkr(e.amount)
    : `${formatMoney(e.amount, e.currency)} (≈ ${formatLkr(e.amountLkr)})`;
}
