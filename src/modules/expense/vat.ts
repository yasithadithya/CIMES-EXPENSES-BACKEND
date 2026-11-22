import { Prisma } from '@prisma/client';

/** Share of a VAT bill that is VAT: always 18% of the bill amount. */
export const VAT_RATE = new Prisma.Decimal('0.18');

/** VAT on a bill amount, rounded to the cent. */
export function vatOf(amount: Prisma.Decimal | string): Prisma.Decimal {
  return new Prisma.Decimal(amount).times(VAT_RATE).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
