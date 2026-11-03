import { Prisma } from '@prisma/client';
import { z } from 'zod';

/**
 * Currencies. Office accounts are always LKR; company accounts may be USD.
 * Rates are always "LKR per 1 USD" (4 decimals), whichever way the money moves.
 */
export const CURRENCIES = ['LKR', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const BASE_CURRENCY: Currency = 'LKR';

export const currencySchema = z.enum(CURRENCIES);

/** Exchange-rate input (LKR per 1 USD): positive, at most 4 decimals; returns a canonical string. */
export const rateInput = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
  .refine((s) => /^\d{1,8}(\.\d{1,4})?$/.test(s), 'Rate must be a positive number with at most 4 decimals')
  .refine((s) => Number(s) > 0, 'Rate must be greater than zero');

type Num = Prisma.Decimal | string | number;
const D = (v: Num) => new Prisma.Decimal(v);

function round2(v: Prisma.Decimal): Prisma.Decimal {
  return v.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** True when a rate must be given to move money between these currencies. */
export function rateRequired(from: string, to: string): boolean {
  return from !== to;
}

/** `amount` in `from` converted to `to` using an LKR-per-USD rate (rounded to cents). */
export function convert(amount: Num, from: string, to: string, rate: Num | null | undefined): Prisma.Decimal {
  if (from === to) return D(amount);
  if (rate === null || rate === undefined) throw new Error(`A rate is needed to convert ${from} to ${to}`);
  if (from === 'USD' && to === 'LKR') return round2(D(amount).times(D(rate)));
  if (from === 'LKR' && to === 'USD') return round2(D(amount).dividedBy(D(rate)));
  throw new Error(`Unsupported conversion ${from} → ${to}`);
}

/** `amount` in LKR. */
export function toLkr(amount: Num, currency: string, rate: Num | null | undefined): Prisma.Decimal {
  return convert(amount, currency, BASE_CURRENCY, rate);
}

/**
 * Whether paying a request needs a rate: when the request and paying-account currencies differ, and for any
 * USD request (the actual rate fixes its LKR value).
 */
export function needsRate(requestCurrency: string, accountCurrency: string): boolean {
  return rateRequired(requestCurrency, accountCurrency) || requestCurrency !== BASE_CURRENCY;
}
