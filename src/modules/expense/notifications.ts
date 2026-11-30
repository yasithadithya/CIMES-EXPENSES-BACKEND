import { prisma } from '../../core/db';
import { events } from '../../core/events';
import { formatMoney, formatWithLkr } from './format';
import { notify } from '../notifications';
import { eligibleApproverIds } from './approvals/engine';
import { REQUEST_TYPE_LABEL } from './shared';

/**
 * Expense notification dispatcher: listens to expense events (emitted after commit) and decides recipients.
 * Delivery (in-app + push + email) is handled by the notifications module.
 */

async function load(expenseId: string) {
  return prisma.expense.findUnique({
    where: { id: expenseId },
    include: {
      category: { select: { name: true } },
      project: { select: { code: true } },
      bankAccount: { select: { name: true, accountNumber: true } },
      fromAccount: { select: { name: true, accountNumber: true } },
    },
  });
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

function summary(e: Loaded): string {
  if (e.requestType === 'TRANSFER') {
    return `Transfer ${formatWithLkr(e)} · ${e.fromAccount?.name ?? '?'} → ${e.bankAccount?.name ?? '?'}`;
  }
  if (e.requestType === 'INCOME') {
    return `Income ${formatWithLkr(e)}${e.project ? ` · ${e.project.code}` : ''} · from ${e.payeeName}`;
  }
  if (e.requestType !== 'EXPENSE') {
    const acct = e.bankAccount ? ` · ${e.bankAccount.name}` : '';
    return `${REQUEST_TYPE_LABEL[e.requestType]} ${formatWithLkr(e)}${acct}`;
  }
  return `${formatWithLkr(e)} · ${e.category.name}${e.project ? ` · ${e.project.code}` : ''} · ${e.payeeName}`;
}

const label = (e: Loaded) => REQUEST_TYPE_LABEL[e.requestType];

/** Current holders of the entry's account (both accounts for a transfer), except `exclude`. */
async function accountHolders(e: Loaded, exclude: string): Promise<string[]> {
  const ids = [e.bankAccountId, e.fromAccountId].filter((x): x is string => !!x);
  if (!ids.length) return [];
  const rows = await prisma.bankAccountAssignment.findMany({
    where: {
      accountId: { in: ids },
      unassignedAt: null,
      userId: { not: exclude },
      user: { isActive: true },
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
}

async function paymentRecorders(exclude: string): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      isActive: true,
      id: { not: exclude },
      roles: {
        some: {
          role: { isActive: true, permissions: { some: { permissionKey: 'expense.payment.record' } } },
        },
      },
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

async function notifyCurrentApprovers(expenseId: string): Promise<void> {
  const e = await load(expenseId);
  if (!e || e.status !== 'PENDING_APPROVAL' || e.currentLevel === null) return;
  const step = await prisma.expenseApprovalStep.findUnique({
    where: { expenseId_cycle_levelNo: { expenseId, cycle: e.currentCycle, levelNo: e.currentLevel } },
  });
  if (!step) return;
  const submitter = await prisma.user.findUnique({
    where: { id: e.submittedById },
    select: { fullName: true },
  });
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
      title: `${label(e)} returned for changes`,
      body: `${summary(e)}. Comment: ${comment}`,
      link: `/m/expenses/${e.id}`,
    });
  });

  events.on('expense.rejected', async ({ expenseId, comment }) => {
    const e = await load(expenseId);
    if (!e) return;
    await notify([e.submittedById], {
      type: 'expense.rejected',
      title: `${label(e)} rejected`,
      body: `${summary(e)}. Reason: ${comment}`,
      link: `/m/expenses/${e.id}`,
    });
  });

  events.on('expense.approved', async ({ expenseId, referenceNo }) => {
    const e = await load(expenseId);
    if (!e) return;

    if (e.requestType === 'ADJUSTMENT' || e.requestType === 'TRANSFER' || e.requestType === 'INCOME') {
      const transfer = e.requestType === 'TRANSFER';
      await notify([e.submittedById, ...(await accountHolders(e, e.submittedById))], {
        type: 'expense.approved',
        title: `${label(e)} approved · ${referenceNo}`,
        body: `${summary(e)} was approved and posted to ${transfer ? 'both accounts' : 'the account'}.`,
        link: `/m/expenses/${e.id}`,
      });
      return;
    }

    const ownAccount = e.requestType === 'EXPENSE' && e.paymentSource === 'USER_ACCOUNT';
    await notify([e.submittedById], {
      type: 'expense.approved',
      title: `${label(e)} approved · ${referenceNo}`,
      body: ownAccount
        ? `${summary(e)} was approved. Pay it from your office account using reference ${referenceNo}, then record the payment.`
        : `${summary(e)} was approved. Reference no. ${referenceNo}.`,
      link: `/m/expenses/${e.id}`,
    });
    if (ownAccount) return;

    if (e.requestType === 'TOP_UP') {
      const holders = await accountHolders(e, e.submittedById);
      if (holders.length) {
        await notify(holders, {
          type: 'expense.approved',
          title: `Top-up approved · ${referenceNo}`,
          body: `${summary(e)} was approved. Finance will transfer it.`,
          link: `/m/expenses/${e.id}`,
        });
      }
    }
    await notify(await paymentRecorders(e.submittedById), {
      type: 'expense.awaiting_payment',
      title: `${e.requestType === 'TOP_UP' ? 'Ready for transfer' : 'Ready for payment'} · ${referenceNo}`,
      body: `${summary(e)}. Use reference ${referenceNo} on the bank ${e.requestType === 'TOP_UP' ? 'transfer' : 'payment'}.`,
      link: `/payments/${e.id}`,
    });
  });

  events.on('expense.partiallyPaid', async ({ expenseId, actorId, part }) => {
    const e = await load(expenseId);
    // Skipped when the rest was paid in the meantime.
    if (!e || e.status !== 'PARTIALLY_PAID') return;
    const body = `${formatMoney(part, e.currency)} of ${summary(e)} has been paid. ${formatMoney(e.amount.minus(e.paidAmount), e.currency)} is still to be paid.`;
    if (e.submittedById !== actorId) {
      await notify([e.submittedById], {
        type: 'expense.partially_paid',
        title: `${label(e)} partially paid · ${e.referenceNo ?? ''}`.trim(),
        body,
        link: `/m/expenses/${e.id}`,
      });
      return;
    }
    // Paid in part by the submitter from their office account: Finance may have to pay the rest.
    await notify(await paymentRecorders(actorId), {
      type: 'expense.awaiting_payment',
      title: `Balance to pay · ${e.referenceNo ?? ''}`.trim(),
      body,
      link: `/payments/${e.id}`,
    });
  });

  events.on('expense.paid', async ({ expenseId, actorId }) => {
    const e = await load(expenseId);
    if (!e) return;
    const recipients = new Set([
      e.submittedById,
      ...(e.requestType === 'TOP_UP' ? await accountHolders(e, '') : []),
    ]);
    recipients.delete(actorId);
    if (recipients.size === 0) return;
    await notify([...recipients], {
      type: 'expense.paid',
      title:
        e.requestType === 'TOP_UP'
          ? `Office account topped up · ${e.referenceNo ?? ''}`.trim()
          : `${label(e)} paid · ${e.referenceNo ?? ''}`.trim(),
      body:
        e.requestType === 'TOP_UP' ? `${summary(e)} has been transferred.` : `${summary(e)} has been paid.`,
      link: `/m/expenses/${e.id}`,
    });
  });
}
