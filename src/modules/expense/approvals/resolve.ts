import { Prisma } from '@prisma/client';

/**
 * Pure approval-rule selection (unit tested).
 *
 * Amount bands are (minAmount, maxAmount]: "over min, up to and including max"; maxAmount null = no upper limit.
 * A band with minAmount 0 therefore matches every positive amount up to max.
 */

export interface RuleLike {
  id: string;
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME' | 'ANY';
  scope: 'PROJECT' | 'GENERAL' | 'ANY';
  categoryId: string | null;
  minAmount: Prisma.Decimal | string | number;
  maxAmount: Prisma.Decimal | string | number | null;
  priority: number;
  isActive: boolean;
}

export interface ExpenseFacts {
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
  scope: 'PROJECT' | 'GENERAL';
  categoryId: string;
  categoryParentId: string | null;
  amount: Prisma.Decimal | string | number;
}

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);

export function inBand(
  rule: Pick<RuleLike, 'minAmount' | 'maxAmount'>,
  amount: Prisma.Decimal | string | number,
): boolean {
  const a = D(amount);
  if (!a.greaterThan(D(rule.minAmount))) return false;
  return rule.maxAmount === null || a.lessThanOrEqualTo(D(rule.maxAmount));
}

/** Specificity tuple: [category (2 exact, 1 parent, 0 any), scope (1/0), type (1/0)]. Null if the rule does not apply. */
export function specificity(rule: RuleLike, e: ExpenseFacts): [number, number, number] | null {
  let cat = 0;
  if (rule.categoryId) {
    if (rule.categoryId === e.categoryId) cat = 2;
    else if (e.categoryParentId && rule.categoryId === e.categoryParentId) cat = 1;
    else return null;
  }
  if (rule.scope !== 'ANY' && rule.scope !== e.scope) return null;
  if (rule.requestType !== 'ANY' && rule.requestType !== e.requestType) return null;
  return [cat, rule.scope === 'ANY' ? 0 : 1, rule.requestType === 'ANY' ? 0 : 1];
}

/** Most specific active rule wins (category > scope > type), then highest priority; only rules whose band contains the amount. */
export function resolveRule<R extends RuleLike>(rules: R[], e: ExpenseFacts): R | null {
  let best: { rule: R; key: number[] } | null = null;
  for (const rule of rules) {
    if (!rule.isActive || !inBand(rule, e.amount)) continue;
    const spec = specificity(rule, e);
    if (!spec) continue;
    const key = [...spec, rule.priority];
    if (
      !best ||
      compareKeys(key, best.key) > 0 ||
      (compareKeys(key, best.key) === 0 && rule.id < best.rule.id)
    ) {
      best = { rule, key };
    }
  }
  return best?.rule ?? null;
}

/** Lexicographic comparison of specificity keys. */
export function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Two (min, max] bands overlap? */
export function bandsOverlap(
  a: Pick<RuleLike, 'minAmount' | 'maxAmount'>,
  b: Pick<RuleLike, 'minAmount' | 'maxAmount'>,
): boolean {
  const aMin = D(a.minAmount);
  const bMin = D(b.minAmount);
  const aBelowBMax = b.maxAmount === null || aMin.lessThan(D(b.maxAmount));
  const bBelowAMax = a.maxAmount === null || bMin.lessThan(D(a.maxAmount));
  return aBelowBMax && bBelowAMax;
}

export function sameMatchKey(
  a: Pick<RuleLike, 'requestType' | 'scope' | 'categoryId'>,
  b: Pick<RuleLike, 'requestType' | 'scope' | 'categoryId'>,
): boolean {
  return (
    a.requestType === b.requestType &&
    a.scope === b.scope &&
    (a.categoryId ?? null) === (b.categoryId ?? null)
  );
}

/** Levels must be 1..n with no gaps or duplicates. */
export function levelsContiguous(levelNos: number[]): boolean {
  const sorted = [...levelNos].sort((x, y) => x - y);
  return sorted.length > 0 && sorted.every((n, i) => n === i + 1);
}
