import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerModules } from '../src/bootstrap';
import * as expenses from '../src/modules/expense/expenses/service';
import { recordPayment } from '../src/modules/expense/payments/service';
import { byCategory, byProject, paidRegister, unpaid } from '../src/modules/expense/reports/service';
import { authFor, createExpense, expenseInput, prisma, standardFixture } from './helpers';

type Base = Awaited<ReturnType<typeof standardFixture>>;
let f: Base & {
  p1: { id: string };
  p2: { id: string };
  materials: { id: string };
  transport: { id: string };
  stationery: { id: string };
  dollars: { id: string };
};

beforeAll(() => registerModules());
beforeEach(async () => {
  const base = await standardFixture();
  const p1 = await prisma.project.create({ data: { code: 'P001', name: 'MV Alpha refit' } });
  const p2 = await prisma.project.create({ data: { code: 'P002', name: 'MV Beta survey' } });
  const parent = await prisma.expenseCategory.create({
    data: { code: 'PRJ', name: 'Project expenses', appliesTo: 'PROJECT' },
  });
  const materials = await prisma.expenseCategory.create({
    data: { code: 'PRJ-MAT', name: 'Materials', appliesTo: 'PROJECT', parentId: parent.id },
  });
  const transport = await prisma.expenseCategory.create({
    data: { code: 'PRJ-TRN', name: 'Transport', appliesTo: 'PROJECT', parentId: parent.id },
  });
  const stationery = await prisma.expenseCategory.create({
    data: { code: 'STA', name: 'Stationery', appliesTo: 'GENERAL' },
  });
  const dollars = await prisma.bankAccount.create({
    data: {
      type: 'COMPANY',
      name: 'USD',
      bankName: 'COM',
      accountNumber: 'USD-1',
      accountName: 'CIMES',
      currency: 'USD',
      openingBalance: '1000',
    },
  });
  f = { ...base, p1, p2, materials, transport, stationery, dollars };
});

type Line = { projectId?: string | null; categoryId: string; amount: string; note?: string | null };

/** A project expense split over `lines` (the header project / category are left to the lines). */
const split = (amount: string, lines: Line[]) => ({
  ...expenseInput(lines[0]!.categoryId, amount),
  scope: 'PROJECT' as const,
  lines,
});

const sum = (xs: { amountLkr: string }[]) =>
  xs.reduce((a, x) => a + Math.round(Number(x.amountLkr) * 100), 0);

describe('split (bulk) expenses', () => {
  it('one request carries several project / category lines and can be edited', async () => {
    const staff = await authFor(f.staff.id);
    let e = await createExpense(staff, {
      ...split('4000', [
        { projectId: f.p1.id, categoryId: f.materials.id, amount: '1000', note: 'Paint' },
        { projectId: f.p1.id, categoryId: f.transport.id, amount: '500' },
        { projectId: f.p2.id, categoryId: f.materials.id, amount: '2500' },
      ]),
      submit: false,
    });
    expect(e).toMatchObject({ amount: '4000.00', lineCount: 3, moreProjects: 1, moreCategories: 1 });
    // The first line is the header (approval rule and reference tokens).
    expect(e.project?.code).toBe('P001');
    expect(e.category.code).toBe('PRJ-MAT');
    expect(
      e.lines.map((l) => [l.lineNo, l.project?.code, l.category.code, l.amount, l.amountLkr, l.note]),
    ).toEqual([
      [1, 'P001', 'PRJ-MAT', '1000.00', '1000.00', 'Paint'],
      [2, 'P001', 'PRJ-TRN', '500.00', '500.00', null],
      [3, 'P002', 'PRJ-MAT', '2500.00', '2500.00', null],
    ]);

    e = await expenses.update(staff, e.id, {
      ...split('1000', [
        { projectId: f.p2.id, categoryId: f.transport.id, amount: '300' },
        { projectId: f.p1.id, categoryId: f.materials.id, amount: '700' },
      ]),
      fileIds: e.attachments.map((a) => a.id),
      version: e.version,
    });
    expect(e).toMatchObject({ amount: '1000.00', lineCount: 2 });
    expect(e.project?.code).toBe('P002');
    expect(e.lines.map((l) => [l.project?.code, l.category.code, l.amount])).toEqual([
      ['P002', 'PRJ-TRN', '300.00'],
      ['P001', 'PRJ-MAT', '700.00'],
    ]);
    expect(await prisma.expenseLine.count({ where: { expenseId: e.id } })).toBe(2);
  });

  it('a request sent without lines gets one line from its header fields', async () => {
    const e = await createExpense(await authFor(f.staff.id), {
      ...expenseInput(f.category.id, '750'),
      submit: false,
    });
    expect(e).toMatchObject({ lineCount: 1, moreProjects: 0, moreCategories: 0 });
    expect(e.lines.map((l) => [l.project, l.category.code, l.amount])).toEqual([[null, 'OFC', '750.00']]);
  });

  it('rejects a total that differs from the lines, and lines that break the scope rules', async () => {
    const staff = await authFor(f.staff.id);
    const lines = [
      { projectId: f.p1.id, categoryId: f.materials.id, amount: '1000' },
      { projectId: f.p2.id, categoryId: f.transport.id, amount: '500' },
    ];
    await expect(createExpense(staff, { ...split('1499.99', lines), submit: false })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    // A project expense line needs a project…
    await expect(
      createExpense(staff, {
        ...split('1500', [lines[0]!, { categoryId: f.transport.id, amount: '500' }]),
        submit: false,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    // …and a project category.
    await expect(
      createExpense(staff, {
        ...split('1500', [lines[0]!, { projectId: f.p2.id, categoryId: f.stationery.id, amount: '500' }]),
        submit: false,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await prisma.expense.count()).toBe(0);

    // A general expense is split over categories only.
    const general = {
      ...expenseInput(f.category.id, '900'),
      lines: [
        { categoryId: f.category.id, amount: '600' },
        { categoryId: f.stationery.id, amount: '300' },
      ],
    };
    await expect(
      createExpense(staff, {
        ...general,
        lines: [general.lines[0]!, { ...general.lines[1]!, projectId: f.p1.id }],
        submit: false,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const e = await createExpense(staff, { ...general, submit: true });
    expect(e).toMatchObject({ status: 'PENDING_APPROVAL', lineCount: 2, moreProjects: 0, moreCategories: 1 });
    expect(e.lines.map((l) => [l.project, l.category.code, l.amount])).toEqual([
      [null, 'OFC', '600.00'],
      [null, 'STA', '300.00'],
    ]);
  });

  it('by-project and by-category totals come from the lines', async () => {
    const staff = await authFor(f.staff.id);
    let e = await createExpense(staff, {
      ...split('4000', [
        { projectId: f.p1.id, categoryId: f.materials.id, amount: '1000' },
        { projectId: f.p1.id, categoryId: f.transport.id, amount: '500' },
        { projectId: f.p2.id, categoryId: f.materials.id, amount: '2500' },
      ]),
      submit: true,
    });
    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    expect(e.status).toBe('APPROVED');
    // A second, single-line expense on P002.
    const single = await createExpense(staff, {
      ...expenseInput(f.transport.id, '200'),
      scope: 'PROJECT' as const,
      projectId: f.p2.id,
      submit: true,
    });
    await expenses.approvalAction(await authFor(f.d1.id), single.id, 'approve', single.version);

    const all = { dateBasis: 'expenseDate' as const };
    expect((await byProject(all)).map((p) => [p.code, p.count, p.total])).toEqual([
      ['P002', 2, '2700.00'],
      ['P001', 1, '1500.00'],
    ]);
    // Filtering by a project counts only that project's lines of a split expense.
    expect((await byProject({ ...all, projectId: f.p1.id })).map((p) => [p.code, p.total])).toEqual([
      ['P001', '1500.00'],
    ]);
    const cats = await byCategory(all);
    expect(cats.map((c) => [c.code, c.count, c.total])).toEqual([['PRJ', 2, '4200.00']]);
    expect(cats[0]!.children.map((c) => [c.code, c.count, c.total])).toEqual([
      ['PRJ-MAT', 1, '3500.00'],
      ['PRJ-TRN', 2, '700.00'],
    ]);
    expect((await byCategory({ ...all, categoryId: f.transport.id })).map((c) => c.total)).toEqual([
      '700.00',
    ]);
    expect((await byCategory({ ...all, projectId: f.p2.id })).map((c) => c.total)).toEqual(['2700.00']);

    // Lists and row reports find a split expense through any of its lines.
    const listed = await expenses.list({
      page: 1,
      pageSize: 20,
      sort: { field: 'createdAt', dir: 'desc' },
      projectId: f.p2.id,
      categoryId: f.materials.id,
    } as Parameters<typeof expenses.list>[0]);
    expect(listed.rows.map((r) => r.id)).toEqual([e.id]);
    const row = (await unpaid({ dateBasis: 'approvedAt' })).find((r) => r.id === e.id)!;
    expect(row).toMatchObject({ project: 'P001, P002', category: 'Materials +1' });
  });

  it('a USD split keeps its lines summing to the LKR value, also after the actual rate at payment', async () => {
    const staff = await authFor(f.staff.id);
    const fin = await authFor(f.fin.id);
    let e = await createExpense(staff, {
      ...split('33.36', [
        { projectId: f.p1.id, categoryId: f.materials.id, amount: '10.01' },
        { projectId: f.p2.id, categoryId: f.transport.id, amount: '20.02' },
        { projectId: f.p2.id, categoryId: f.materials.id, amount: '3.33' },
      ]),
      currency: 'USD' as const,
      exchangeRate: '300.33',
      submit: true,
    });
    expect(e.amountLkr).toBe('10019.01');
    expect(e.lines.map((l) => l.amountLkr)).toEqual(['3006.30', '6012.61', '1000.10']);
    expect(sum(e.lines)).toBe(Math.round(Number(e.amountLkr) * 100));

    e = await expenses.approvalAction(await authFor(f.d1.id), e.id, 'approve', e.version);
    await recordPayment(fin, e.id, {
      version: e.version,
      paidAt: new Date().toISOString(),
      bankAccountId: f.dollars.id,
      slipOrTxnNo: 'FX-SPLIT',
      amount: '33.36',
      exchangeRate: '301.5',
    });
    const paid = await expenses.getDetail(fin, e.id);
    expect(paid).toMatchObject({ status: 'PAID', exchangeRate: '301.5000', amountLkr: '10058.04' });
    // Re-based at 301.5; the last line takes the rounding remainder.
    expect(paid.lines.map((l) => l.amountLkr)).toEqual(['3018.02', '6036.03', '1003.99']);
    expect(sum(paid.lines)).toBe(1005804);
    expect((await byProject({ dateBasis: 'expenseDate' })).map((p) => [p.code, p.total])).toEqual([
      ['P002', '7040.02'],
      ['P001', '3018.02'],
    ]);
    expect((await paidRegister({ dateBasis: 'paidAt' })).map((r) => [r.project, r.category])).toEqual([
      ['P001, P002', 'Materials +1'],
    ]);
  });
});
