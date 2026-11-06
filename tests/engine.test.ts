import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as expenses from '../src/modules/expense/expenses/service';
import { authFor, createExpense, expenseInput, makeReceipt, makeRole, makeUser, prisma, standardFixture } from './helpers';

type Fixture = Awaited<ReturnType<typeof standardFixture>>;
let f: Fixture;

beforeAll(() => registerModules());
beforeEach(async () => {
  f = await standardFixture();
});

async function submitted(amount: string, submitterId = f.staff.id) {
  const auth = await authFor(submitterId);
  return createExpense(auth, { ...expenseInput(f.category.id, amount), submit: true });
}

describe('receipts', () => {
  it('requires a receipt or slip to submit an expense, but not to save a draft', async () => {
    const auth = await authFor(f.staff.id);
    const input = expenseInput(f.category.id, '1000');
    await expect(expenses.create(auth, { ...input, submit: true })).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
    expect(await prisma.expense.count()).toBe(0);

    const draft = await expenses.create(auth, { ...input, submit: false });
    expect(draft.status).toBe('DRAFT');
    await expect(expenses.submit(auth, draft.id, draft.version)).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
    });
  });

  it('a part photo alone does not count as a receipt', async () => {
    const auth = await authFor(f.staff.id);
    const photo = await makeReceipt(f.staff.id, 'PRODUCT_PHOTO');
    await expect(
      expenses.create(auth, { ...expenseInput(f.category.id, '1000'), fileIds: [photo.id], submit: true }),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });

  it('submits once a receipt is attached', async () => {
    const auth = await authFor(f.staff.id);
    const receipt = await makeReceipt(f.staff.id);
    const e = await expenses.create(auth, {
      ...expenseInput(f.category.id, '1000'),
      fileIds: [receipt.id],
      submit: true,
    });
    expect(e.status).toBe('PENDING_APPROVAL');
  });
});

describe('step snapshot and progression', () => {
  it('snapshots the matching rule levels on submit', async () => {
    const e = await submitted('75000');
    expect(e.status).toBe('PENDING_APPROVAL');
    expect(e.steps.map((s) => [s.levelNo, s.label, s.status, s.cycle])).toEqual([
      [1, 'Finance', 'PENDING', 1],
      [2, 'Director', 'PENDING', 1],
    ]);
    expect(e.currentLevel).toBe(1);
  });

  it('later matrix edits do not change in-flight expenses', async () => {
    const e = await submitted('75000');
    await prisma.approvalRuleLevel.updateMany({ data: { label: 'Changed' } });
    const after = await expenses.getDetail(await authFor(f.staff.id), e.id);
    expect(after.steps.map((s) => s.label)).toEqual(['Finance', 'Director']);
  });

  it('approves level by level and generates the reference on the final level', async () => {
    let e = await submitted('75000');
    e = await expenses.approvalAction(await authFor(f.fin.id), e.id, 'approve', e.version);
    expect(e.status).toBe('PENDING_APPROVAL');
    expect(e.currentLevel).toBe(2);
    expect(e.referenceNo).toBeNull();
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.status).toBe('APPROVED');
    expect(e.referenceNo).toMatch(/^CIMES\/\d{2}\/00001$/);
    expect(e.steps.every((s) => s.status === 'APPROVED')).toBe(true);
  });

  it('only the current level can act', async () => {
    const e = await submitted('75000');
    await expect(
      expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('return → resubmit starts a new cycle from level 1', async () => {
    let e = await submitted('75000');
    e = await expenses.approvalAction(await authFor(f.fin.id), e.id, 'approve', e.version);
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'return', e.version, 'Need quotation');
    expect(e.status).toBe('RETURNED');
    expect(e.steps.find((s) => s.levelNo === 2 && s.cycle === 1)?.status).toBe('RETURNED');

    e = await expenses.submit(await authFor(f.staff.id), e.id, e.version);
    expect(e.currentCycle).toBe(2);
    expect(e.currentLevel).toBe(1);
    const cycle2 = e.steps.filter((s) => s.cycle === 2);
    expect(cycle2.map((s) => s.status)).toEqual(['PENDING', 'PENDING']);
  });

  it('reject ends the flow, skips remaining levels and issues no reference', async () => {
    let e = await submitted('75000');
    e = await expenses.approvalAction(await authFor(f.fin.id), e.id, 'reject', e.version, 'No budget');
    expect(e.status).toBe('REJECTED');
    expect(e.referenceNo).toBeNull();
    expect(e.steps.map((s) => s.status)).toEqual(['REJECTED', 'SKIPPED']);
  });

  it('reject and return require a comment', async () => {
    const e = await submitted('1000');
    await expect(
      expenses.approvalAction(await authFor(f.d1.id), e.id, 'reject', e.version, '  '),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('blocks submission when no rule matches', async () => {
    await prisma.approvalRule.updateMany({ data: { isActive: false } });
    await expect(submitted('1000')).rejects.toMatchObject({
      code: 'BUSINESS_RULE',
      message: 'No approval rule configured',
    });
  });
});

describe('self-approval', () => {
  it('a submitter can never approve their own expense', async () => {
    const both = await makeUser([f.directorRole.id, f.staffRole.id], 'dirstaff');
    const e = await submitted('1000', both.id);
    await expect(
      expenses.approvalAction(await authFor(both.id), e.id, 'approve', e.version),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const pending = await expenses.pendingForApprover(await authFor(both.id));
    expect(pending.find((p) => p.id === e.id)).toBeUndefined();
  });

  it('blocks submit when the submitter is the only eligible approver at a level', async () => {
    const soloRole = await makeRole('Solo', ['expense.approve', 'expense.create', 'expense.view.own']);
    const solo = await makeUser([soloRole.id], 'solo');
    await prisma.approvalRule.updateMany({ data: { isActive: false } });
    await prisma.approvalRule.create({
      data: {
        name: 'Solo',
        minAmount: '0',
        levels: { create: [{ levelNo: 1, approverType: 'ROLE', roleId: soloRole.id, label: 'Solo' }] },
      },
    });
    await expect(submitted('1000', solo.id)).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });

  it('users without expense.approve are not eligible even if they hold the level role', async () => {
    const noApprove = await makeUser([f.staffRole.id], 'plain');
    await prisma.approvalRule.updateMany({ data: { isActive: false } });
    await prisma.approvalRule.create({
      data: {
        name: 'User level',
        minAmount: '0',
        levels: { create: [{ levelNo: 1, approverType: 'USER', userId: noApprove.id, label: 'Named user' }] },
      },
    });
    await expect(submitted('1000')).rejects.toMatchObject({ code: 'BUSINESS_RULE' });
  });
});

describe('concurrency', () => {
  it('two directors acting at once: one succeeds, the other gets CONFLICT', async () => {
    const e = await submitted('1000');
    const results = await Promise.allSettled([
      expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version),
      expenses.approvalAction(await authFor(f.d2.id), e.id, 'reject', e.version, 'No'),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toMatchObject({ code: 'CONFLICT' });
    const steps = await prisma.expenseApprovalStep.findMany({ where: { expenseId: e.id } });
    expect(steps.filter((s) => s.actedById)).toHaveLength(1);
  });

  it('a stale version is rejected', async () => {
    const e = await submitted('1000');
    await expect(
      expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version - 1),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('reference sequence', () => {
  it('parallel final approvals get unique, gap-free sequence numbers', async () => {
    const N = 12;
    const items = [];
    for (let i = 0; i < N; i++) items.push(await submitted(String(1000 + i)));
    const [a1, a2] = [await authFor(f.d1.id), await authFor(f.d2.id)];
    const approved = await Promise.all(
      items.map((e, i) => expenses.approvalAction(i % 2 ? a1 : a2, e.id, 'approve', e.version)),
    );
    const refs = approved.map((e) => e.referenceNo);
    expect(new Set(refs).size).toBe(N);
    const seqs = refs.map((r) => Number(r!.split('/').pop())).sort((x, y) => x - y);
    expect(seqs).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  });

  it('a cancelled approved expense keeps its number and it is never reused', async () => {
    let e = await submitted('1000');
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    const cancelRole = await makeRole('Canceller', ['expense.cancel', 'expense.view.all']);
    const canceller = await makeUser([cancelRole.id], 'canceller');
    const cancelled = await expenses.cancelApproved(
      await authFor(canceller.id),
      e.id,
      e.version,
      'Duplicate',
    );
    expect(cancelled.referenceNo).toBe(e.referenceNo);
    let next = await submitted('2000');
    next = await expenses.approvalAction(await authFor(f.d1.id), next.id, 'approve', next.version);
    expect(next.referenceNo).not.toBe(e.referenceNo);
    expect(next.referenceNo).toMatch(/00002$/);
  });
});
