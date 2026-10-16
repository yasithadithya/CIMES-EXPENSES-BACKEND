import type { Prisma } from '@prisma/client';

const fmt = new Intl.NumberFormat('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** `LKR 12,345.00` (display only). */
export function formatLkr(amount: Prisma.Decimal | string | number): string {
  return `LKR ${fmt.format(Number(amount.toString()))}`;
}
