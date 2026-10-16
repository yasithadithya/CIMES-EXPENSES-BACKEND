import { prisma } from '../../core/db';
import { events } from '../../core/events';
import { formatLkr } from './format';
import { notify } from '../notifications';
import { eligibleApproverIds } from './approvals/engine';

/**
 * Expense notification dispatcher: listens to expense events (emitted after commit) and decides recipients.
 * Delivery (in-app + push + email) is handled by the notifications module.
 */

async function load(expenseId: string) {
  return prisma.expense.findUnique({
    where: { id: expenseId },
    include: { category: { select: { name: true } }, project: { select: { code: true } } },
  });
}

function summary(e: NonNullable<Awaited<ReturnType<typeof load>>>): string {
  return `${formatLkr(e.amount)} · ${e.category.name}${e.project ? ` · ${e.project.code}` : ''} · ${e.payeeName}`;
}

async function notifyCurrentApprovers(expenseId: string): Promise<void> {
  const e = await load(expenseId);
  if (!e || e.status !== 'PENDING_APPROVAL' || e.currentLevel === null) return;
  const step = await prisma.expenseApprovalStep.findUnique({
    where: { expenseId_cycle_levelNo: { expenseId, cycle: e.currentCycle, levelNo: e.currentLevel } },
  });
  if (!step) return;
  const submitter = await prisma.user.findUnique({ where: { id: e.submittedById }, select: { fullName: true } });
  const approvers = await eligibleApproverIds(prisma, step, e.submittedById);
  await notify(approvers, {
    type: 'expense.approval_needed',
    title: `Approval needed (${step.label})`,
    body: `${submitter?.fullName ?? 'A colleague'} requests ${summary(e)}`,
    link: `/m/approvals/${e.id}`,
    emailLines: [`Description: ${e.description}`],
  });
}

export function registerExpenseNotifications(): void {
  events.on('expense.submitted', ({ expenseId }) => notifyCurrentApprovers(expenseId));
  events.on('expense.stepApproved', ({ expenseId }) => notifyCurrentApprovers(expenseId));

  events.on('expense.returned', async ({ expenseId, comment }) => {
    const e = await load(expenseId);
    if (!e) return;
    await notify([e.submittedById], {
      type: 'expense.returned',
      title: 'Expense returned for changes',
      body: `${summary(e)}. Comment: ${comment}`,
      link: `/m/expenses/${e.id}`,
    });
  });

  events.on('expense.rejected', async ({ expenseId, comment }) => {
    const e = await load(expenseId);
    if (!e) return;
    await notify([e.submittedById], {
      type: 'expense.rejected',
      title: 'Expense rejected',
      body: `${summary(e)}. Reason: ${comment}`,
      link: `/m/expenses/${e.id}`,
    });
  });

  events.on('expense.approved', async ({ expenseId, referenceNo }) => {
    const e = await load(expenseId);
    if (!e) return;
    await notify([e.submittedById], {
      type: 'expense.approved',
      title: `Expense approved · ${referenceNo}`,
      body: `${summary(e)} was approved. Reference no. ${referenceNo}.`,
      link: `/m/expenses/${e.id}`,
    });
    const finance = await prisma.user.findMany({
      where: {
        isActive: true,
        id: { not: e.submittedById },
        roles: { some: { role: { isActive: true, permissions: { some: { permissionKey: 'expense.payment.record' } } } } },
      },
      select: { id: true },
    });
    await notify(
      finance.map((u) => u.id),
      {
        type: 'expense.awaiting_payment',
        title: `Ready for payment · ${referenceNo}`,
        body: `${summary(e)}. Use reference ${referenceNo} on the bank payment.`,
        link: `/payments/${e.id}`,
      },
    );
  });

  events.on('expense.paid', async ({ expenseId }) => {
    const e = await load(expenseId);
    if (!e) return;
    await notify([e.submittedById], {
      type: 'expense.paid',
      title: `Expense paid · ${e.referenceNo ?? ''}`.trim(),
      body: `${summary(e)} has been paid.`,
      link: `/m/expenses/${e.id}`,
    });
  });
}
