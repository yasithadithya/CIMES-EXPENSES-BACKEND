import { Prisma } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { events } from '../../../core/events';
import { BusinessRuleError, ConflictError, NotFoundError, fieldError } from '../../../core/http';
import { actorFrom, recordAudit } from '../../audit';
import { syncAttachments } from '../../files';

export const PAYMENT_OWNER = 'PAYMENT';

export interface PaymentInput {
  version: number;
  paidAt: string;
  bankName: string;
  accountRef?: string | null;
  slipOrTxnNo: string;
  amount: string;
  slipFileId?: string | null;
}

/** Records the (single, full) payment for an APPROVED expense → PAID. */
export async function recordPayment(auth: AuthContext, expenseId: string, input: PaymentInput): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!e) throw new NotFoundError('Expense not found');
    if (e.status !== 'APPROVED') throw new BusinessRuleError('Only approved expenses can be paid');
    if (e.version !== input.version) throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    if (!new Prisma.Decimal(input.amount).equals(e.amount)) {
      throw fieldError('amount', `Payment amount must equal the approved amount (${e.amount.toFixed(2)})`);
    }
    const paidAt = new Date(input.paidAt);
    if (paidAt.getTime() > Date.now() + 5 * 60_000) throw fieldError('paidAt', 'Payment date cannot be in the future');

    const bumped = await tx.expense.updateMany({
      where: { id: expenseId, version: input.version, status: 'APPROVED' },
      data: { status: 'PAID', paidAt, version: { increment: 1 } },
    });
    if (bumped.count !== 1) throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');

    const payment = await tx.payment.create({
      data: {
        expenseId,
        paidAt,
        bankName: input.bankName,
        accountRef: input.accountRef || null,
        slipOrTxnNo: input.slipOrTxnNo,
        amount: e.amount,
        slipFileId: input.slipFileId ?? null,
        recordedById: auth.user.id,
      },
    });
    if (input.slipFileId) {
      await syncAttachments(tx, { ownerType: PAYMENT_OWNER, ownerId: payment.id, fileIds: [input.slipFileId], uploaderId: auth.user.id, kinds: ['PAYMENT_SLIP'] });
    }
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.paid',
      entityType: 'Expense',
      entityId: expenseId,
      before: { status: e.status },
      after: {
        status: 'PAID',
        referenceNo: e.referenceNo,
        paidAt: paidAt.toISOString(),
        bankName: payment.bankName,
        slipOrTxnNo: payment.slipOrTxnNo,
        amount: payment.amount.toFixed(2),
      },
    });
  });
  events.emit('expense.paid', { expenseId, actorId: auth.user.id });
}
