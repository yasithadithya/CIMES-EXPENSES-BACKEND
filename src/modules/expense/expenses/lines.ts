import { Prisma, type Expense } from '@prisma/client';
import type { Tx } from '../../../core/db';
import { toLkr } from '../currency';

/**
 * Request lines: how one request is split over projects and categories ("bulk" expenses).
 * Every request has at least one line (other request types get a single line mirroring the header),
 * and the lines always add up to the header amount, in the request currency and in LKR.
 */

/** A validated line, in the request currency. */
export interface LineInput {
  projectId: string | null;
  categoryId: string;
  amount: Prisma.Decimal | string;
  note?: string | null;
}

export interface LineData {
  lineNo: number;
  projectId: string | null;
  categoryId: string;
  amount: Prisma.Decimal;
  amountLkr: Prisma.Decimal;
  note: string | null;
}

/**
 * Adds line numbers and LKR values. Each line is converted at the request's rate; the last line takes
 * the rounding remainder so the lines always sum to the header's LKR value.
 */
export function buildLines(
  lines: LineInput[],
  currency: string,
  rate: Prisma.Decimal | string | null,
  headerLkr: Prisma.Decimal,
): LineData[] {
  let used = new Prisma.Decimal(0);
  return lines.map((l, i) => {
    const amount = new Prisma.Decimal(l.amount);
    const amountLkr = i === lines.length - 1 ? headerLkr.minus(used) : toLkr(amount, currency, rate);
    used = used.plus(amountLkr);
    return {
      lineNo: i + 1,
      projectId: l.projectId ?? null,
      categoryId: l.categoryId,
      amount,
      amountLkr,
      note: l.note?.trim() || null,
    };
  });
}

/** Replaces a request's lines. */
export async function syncLines(tx: Tx, expenseId: string, lines: LineData[]): Promise<void> {
  await tx.expenseLine.deleteMany({ where: { expenseId } });
  await tx.expenseLine.createMany({ data: lines.map((l) => ({ ...l, expenseId })) });
}

/** Recomputes the lines' LKR values after the request's rate (and LKR value) changed, e.g. at payment. */
export async function relkrLines(
  tx: Tx,
  expense: Pick<Expense, 'id' | 'currency' | 'exchangeRate' | 'amountLkr'>,
): Promise<void> {
  const rows = await tx.expenseLine.findMany({
    where: { expenseId: expense.id },
    orderBy: { lineNo: 'asc' },
  });
  const rebuilt = buildLines(rows, expense.currency, expense.exchangeRate, expense.amountLkr);
  for (const [i, row] of rows.entries()) {
    const amountLkr = rebuilt[i]!.amountLkr;
    if (!amountLkr.equals(row.amountLkr))
      await tx.expenseLine.update({ where: { id: row.id }, data: { amountLkr } });
  }
}

/** Distinct project codes ("P001, P002") and "Category +n" labels for row reports and lists. */
export function lineLabels(
  lines: { project: { code: string } | null; category: { name: string } }[],
  fallback: { project: { code: string } | null; category: { name: string } },
): { project: string | null; category: string } {
  if (lines.length === 0)
    return { project: fallback.project?.code ?? null, category: fallback.category.name };
  const projects = [...new Set(lines.map((l) => l.project?.code).filter((x): x is string => !!x))];
  const categories = [...new Set(lines.map((l) => l.category.name))];
  return {
    project: projects.length ? projects.join(', ') : null,
    category: categories.length > 1 ? `${categories[0]} +${categories.length - 1}` : categories[0]!,
  };
}
