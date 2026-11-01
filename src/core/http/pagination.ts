import { z } from 'zod';

export const paginationQuery = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};

/** `?sort=field:asc|desc`, restricted to an allow-list of fields. */
export function sortQuery<const F extends readonly [string, ...string[]]>(
  fields: F,
  fallback: `${F[number]}:${'asc' | 'desc'}`,
) {
  return z
    .string()
    .regex(/^[A-Za-z]+:(asc|desc)$/, 'Sort must look like field:asc or field:desc')
    .refine((s) => (fields as readonly string[]).includes(s.split(':')[0] ?? ''), {
      message: `Sort field must be one of: ${fields.join(', ')}`,
    })
    .default(fallback)
    .transform((s) => {
      const [field, dir] = s.split(':') as [F[number], 'asc' | 'desc'];
      return { field, dir };
    });
}

export function skipTake(page: number, pageSize: number): { skip: number; take: number } {
  return { skip: (page - 1) * pageSize, take: pageSize };
}

/** Booleans in query strings ("true"/"false"). */
export const queryBoolean = z.enum(['true', 'false']).transform((v) => v === 'true');

export const idParams = z.object({ id: z.string().uuid() });

/** Money input: accepts a number or numeric string with at most 2 decimals; returns a canonical string. */
export const moneyInput = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
  .refine((s) => /^\d{1,12}(\.\d{1,2})?$/.test(s), 'Amount must be a positive number with at most 2 decimals')
  .refine((s) => Number(s) > 0, 'Amount must be greater than zero');

/** Optional money that may be zero (e.g. band minimum). */
export const moneyInputAllowZero = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
  .refine((s) => /^\d{1,12}(\.\d{1,2})?$/.test(s), 'Amount must be a number with at most 2 decimals');

/** Money that may be negative (e.g. an opening balance on an overdrawn or loan-linked account). */
export const moneyInputSigned = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v.trim()))
  .refine((s) => /^-?\d{1,12}(\.\d{1,2})?$/.test(s), 'Amount must be a number with at most 2 decimals');

export const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Invalid date');
