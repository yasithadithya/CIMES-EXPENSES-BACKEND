import { describe, expect, it } from 'vitest';
import {
  bandsOverlap,
  inBand,
  levelsContiguous,
  resolveRule,
  type RuleLike,
} from '../src/modules/expense/approvals/resolve';

const base: Omit<RuleLike, 'id'> = {
  requestType: 'ANY',
  scope: 'ANY',
  categoryId: null,
  minAmount: '0',
  maxAmount: null,
  priority: 0,
  isActive: true,
};
const rule = (id: string, over: Partial<RuleLike> = {}): RuleLike => ({ ...base, id, ...over });
const facts = {
  requestType: 'EXPENSE' as const,
  scope: 'PROJECT' as const,
  categoryId: 'child',
  categoryParentId: 'parent',
  amount: '20000',
};

describe('approval rule resolution', () => {
  it('returns null when nothing matches', () => {
    expect(resolveRule([rule('a', { scope: 'GENERAL' })], facts)).toBeNull();
    expect(resolveRule([], facts)).toBeNull();
  });

  it('bands are (min, max]: max inclusive, min exclusive', () => {
    const r = rule('a', { minAmount: '0', maxAmount: '50000' });
    expect(inBand(r, '50000')).toBe(true);
    expect(inBand(r, '50000.01')).toBe(false);
    expect(inBand(rule('b', { minAmount: '50000' }), '50000')).toBe(false);
    expect(inBand(rule('b', { minAmount: '50000' }), '50000.01')).toBe(true);
  });

  it('picks the band that contains the amount', () => {
    const low = rule('low', { maxAmount: '50000' });
    const high = rule('high', { minAmount: '50000' });
    expect(resolveRule([low, high], { ...facts, amount: '1000' })?.id).toBe('low');
    expect(resolveRule([low, high], { ...facts, amount: '75000' })?.id).toBe('high');
  });

  it('category beats scope beats type', () => {
    const byType = rule('type', { requestType: 'EXPENSE' });
    const byScope = rule('scope', { scope: 'PROJECT' });
    const byParent = rule('parent', { categoryId: 'parent' });
    const byChild = rule('child', { categoryId: 'child' });
    expect(resolveRule([byType, byScope], facts)?.id).toBe('scope');
    expect(resolveRule([byType, byScope, byParent], facts)?.id).toBe('parent');
    expect(resolveRule([byType, byScope, byParent, byChild], facts)?.id).toBe('child');
  });

  it('a parent-category rule matches its children', () => {
    expect(resolveRule([rule('p', { categoryId: 'parent' })], facts)?.id).toBe('p');
    expect(resolveRule([rule('x', { categoryId: 'other' })], facts)).toBeNull();
  });

  it('priority breaks ties between equally specific rules', () => {
    const a = rule('a', { scope: 'PROJECT', priority: 1 });
    const b = rule('b', { requestType: 'ANY', scope: 'PROJECT', priority: 5 });
    expect(resolveRule([a, b], facts)?.id).toBe('b');
  });

  it('ignores inactive rules', () => {
    expect(resolveRule([rule('a', { isActive: false })], facts)).toBeNull();
  });

  it('detects overlapping bands', () => {
    expect(bandsOverlap(rule('a', { maxAmount: '50000' }), rule('b', { minAmount: '50000' }))).toBe(false);
    expect(bandsOverlap(rule('a', { maxAmount: '50000' }), rule('b', { minAmount: '40000' }))).toBe(true);
    expect(bandsOverlap(rule('a'), rule('b', { minAmount: '1000000' }))).toBe(true);
  });

  it('requires contiguous levels from 1', () => {
    expect(levelsContiguous([1, 2, 3])).toBe(true);
    expect(levelsContiguous([2, 1])).toBe(true);
    expect(levelsContiguous([1, 3])).toBe(false);
    expect(levelsContiguous([1, 1])).toBe(false);
    expect(levelsContiguous([])).toBe(false);
  });
});
