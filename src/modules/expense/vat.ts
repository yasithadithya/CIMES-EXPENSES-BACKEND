import { Prisma } from '@prisma/client';

/** VAT rate: 18%. Bill amounts include VAT, so a bill of 118 is 100 without VAT plus 18 VAT. */
export const VAT_RATE = new Prisma.Decimal('0.18');

/** VAT inside a VAT-inclusive bill amount: amount × 0.18 / 1.18, rounded to the cent. */
export function vatOf(amount: Prisma.Decimal | string): Prisma.Decimal {
  return new Prisma.Decimal(amount)
    .times(VAT_RATE)
    .dividedBy(VAT_RATE.plus(1))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
