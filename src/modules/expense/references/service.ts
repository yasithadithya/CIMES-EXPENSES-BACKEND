import { Prisma, type ReferenceFormat } from '@prisma/client';
import { prisma, type Tx } from '../../../core/db';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../core/http';
import { recordAudit, type AuditActor } from '../../audit';
import { compareKeys } from '../approvals/resolve';
import { renderReference, renderScopeKey, validateTemplate, type TemplateContext } from './template';

export const DEFAULT_TEMPLATE = 'CIMES/{YY}/{SEQ:5}';

interface FormatFacts {
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
  scope: 'PROJECT' | 'GENERAL';
  categoryId: string;
  categoryParentId: string | null;
}

/** Most specific active format wins (category > scope > type), then priority. Same rule as the approval matrix. */
export function selectFormat<
  F extends Pick<ReferenceFormat, 'id' | 'requestType' | 'scope' | 'categoryId' | 'priority' | 'isActive'>,
>(formats: F[], e: FormatFacts): F | null {
  let best: { f: F; key: number[] } | null = null;
  for (const f of formats) {
    if (!f.isActive) continue;
    let cat = 0;
    if (f.categoryId) {
      if (f.categoryId === e.categoryId) cat = 2;
      else if (e.categoryParentId && f.categoryId === e.categoryParentId) cat = 1;
      else continue;
    }
    if (f.scope && f.scope !== e.scope) continue;
    if (f.requestType && f.requestType !== e.requestType) continue;
    const key = [cat, f.scope ? 1 : 0, f.requestType ? 1 : 0, f.priority];
    const cmp = best ? compareKeys(key, best.key) : 1;
    if (cmp > 0 || (cmp === 0 && best && f.id < best.f.id)) best = { f, key };
  }
  return best?.f ?? null;
}

/** Atomically increments and returns the next value for a sequence scope (row-locked upsert). */
export async function nextSequence(tx: Tx, scopeKey: string): Promise<number> {
  const rows = await tx.$queryRaw<{ lastValue: number }[]>(Prisma.sql`
    INSERT INTO "ReferenceSequence" ("scopeKey", "lastValue", "updatedAt")
    VALUES (${scopeKey}, 1, NOW())
    ON CONFLICT ("scopeKey") DO UPDATE SET "lastValue" = "ReferenceSequence"."lastValue" + 1, "updatedAt" = NOW()
    RETURNING "lastValue"`);
  const v = rows[0]?.lastValue;
  if (typeof v !== 'number') throw new Error('Sequence upsert returned no value');
  return v;
}

/**
 * Generates the reference number inside the approval transaction. Numbers are never reused; if a rendered
 * number already exists (e.g. after a template change), the next sequence value is taken.
 */
export async function generateReference(
  tx: Tx,
  expense: {
    requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
    scope: 'PROJECT' | 'GENERAL';
    categoryId: string;
    projectId: string | null;
  },
  date: Date,
): Promise<{ referenceNo: string; formatId: string | null; template: string }> {
  const category = await tx.expenseCategory.findUniqueOrThrow({ where: { id: expense.categoryId } });
  const project = expense.projectId
    ? await tx.project.findUnique({ where: { id: expense.projectId } })
    : null;
  const formats = await tx.referenceFormat.findMany({ where: { isActive: true } });
  const format = selectFormat(formats, { ...expense, categoryParentId: category.parentId });
  const template = format?.template ?? DEFAULT_TEMPLATE;
  const ctx: TemplateContext = {
    date,
    requestType: expense.requestType,
    scope: expense.scope,
    categoryCode: category.code,
    projectCode: project?.code ?? null,
  };
  const scopeKey = renderScopeKey(template, ctx);
  for (let attempt = 0; attempt < 20; attempt++) {
    const seq = await nextSequence(tx, scopeKey);
    const referenceNo = renderReference(template, ctx, seq);
    const clash = await tx.expense.findUnique({ where: { referenceNo }, select: { id: true } });
    if (!clash) return { referenceNo, formatId: format?.id ?? null, template };
  }
  throw new BusinessRuleError('Could not allocate a unique reference number; check reference formats');
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Admin: formats CRUD + preview â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface FormatInput {
  name: string;
  template: string;
  requestType?: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME' | null;
  scope?: 'PROJECT' | 'GENERAL' | null;
  categoryId?: string | null;
  priority: number;
  isActive: boolean;
}

function assertTemplate(template: string): void {
  const v = validateTemplate(template);
  if (!v.ok) {
    throw new ValidationError('Invalid template', {
      body: { formErrors: [], fieldErrors: { template: v.errors } },
    });
  }
}

async function assertUniqueMatch(tx: Tx, input: FormatInput, selfId?: string): Promise<void> {
  if (!input.isActive) return;
  const clash = await tx.referenceFormat.findFirst({
    where: {
      isActive: true,
      requestType: input.requestType ?? null,
      scope: input.scope ?? null,
      categoryId: input.categoryId ?? null,
      priority: input.priority,
      ...(selfId ? { id: { not: selfId } } : {}),
    },
  });
  if (clash) {
    throw new BusinessRuleError(
      `Format "${clash.name}" already covers the same type/scope/category with the same priority`,
    );
  }
}

const include = { category: { select: { id: true, code: true, name: true } } } as const;

export function list() {
  return prisma.referenceFormat.findMany({
    include,
    orderBy: [{ isActive: 'desc' }, { priority: 'desc' }, { name: 'asc' }],
  });
}

export async function create(input: FormatInput, actor: AuditActor) {
  assertTemplate(input.template);
  return prisma.$transaction(async (tx) => {
    await assertUniqueMatch(tx, input);
    const row = await tx.referenceFormat.create({ data: input, include });
    await recordAudit(tx, {
      ...actor,
      action: 'referenceFormat.created',
      entityType: 'ReferenceFormat',
      entityId: row.id,
      after: row,
    });
    return row;
  });
}

export async function update(id: string, input: FormatInput, actor: AuditActor) {
  assertTemplate(input.template);
  return prisma.$transaction(async (tx) => {
    const before = await tx.referenceFormat.findUnique({ where: { id } });
    if (!before) throw new NotFoundError('Reference format not found');
    await assertUniqueMatch(tx, input, id);
    const row = await tx.referenceFormat.update({ where: { id }, data: input, include });
    await recordAudit(tx, {
      ...actor,
      action: 'referenceFormat.updated',
      entityType: 'ReferenceFormat',
      entityId: id,
      before,
      after: row,
    });
    return row;
  });
}

export async function preview(input: {
  template: string;
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
  scope: 'PROJECT' | 'GENERAL';
  categoryId?: string;
  projectId?: string;
}) {
  const v = validateTemplate(input.template);
  if (!v.ok) return { valid: false, errors: v.errors, example: null, nextValue: null };
  const category = input.categoryId
    ? await prisma.expenseCategory.findUnique({ where: { id: input.categoryId } })
    : null;
  const project = input.projectId
    ? await prisma.project.findUnique({ where: { id: input.projectId } })
    : null;
  const ctx: TemplateContext = {
    date: new Date(),
    requestType: input.requestType,
    scope: input.scope,
    categoryCode: category?.code ?? 'CAT',
    projectCode: input.scope === 'PROJECT' ? (project?.code ?? 'PRJ001') : null,
  };
  const scopeKey = renderScopeKey(input.template, ctx);
  const seq = await prisma.referenceSequence.findUnique({ where: { scopeKey } });
  const nextValue = (seq?.lastValue ?? 0) + 1;
  return { valid: true, errors: [], example: renderReference(input.template, ctx, nextValue), nextValue };
}
