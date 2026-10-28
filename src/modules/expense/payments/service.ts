import { Prisma } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { events } from '../../../core/events';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError, fieldError } from '../../../core/http';
import { actorFrom, recordAudit } from '../../audit';
import { syncAttachments } from '../../files';
import { canPay } from '../expenses/service';

export const PAYMENT_OWNER = 'PAYMENT';

export interface PaymentInput {
  version: number;
  paidAt: string;
  /** Company account the money left from. Ignored for office-account expenses (their own account is used). */
  bankAccountId?: string | null;
  slipOrTxnNo: string;
  amount: string;
  slipFileId?: string | null;
}

/**
 * Records the (single, full) payment of an APPROVED expense or top-up → PAID.
 * - Office-account expense: paid from that account, recorded by the submitter (or Finance).
 * - Company-account expense / top-up: Finance chooses the company account it was paid from.
 */
export async function recordPayment(auth: AuthContext, expenseId: string, input: PaymentInput): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!e) throw new NotFoundError('Expense not found');
    if (e.requestType === 'ADJUSTMENT') throw new BusinessRuleError('Adjustments are posted when approved; there is no payment to record');
    if (e.status !== 'APPROVED') throw new BusinessRuleError('Only approved requests can be paid');
    if (!canPay(auth, e)) throw new ForbiddenError('You are not allowed to record this payment');
    if (e.version !== input.version) throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    if (!new Prisma.Decimal(input.amount).equals(e.amount)) {
      throw fieldError('amount', `Payment amount must equal the approved amount (${e.amount.toFixed(2)})`);
    }
    const paidAt = new Date(input.paidAt);
    if (paidAt.getTime() > Date.now() + 5 * 60_000) throw fieldError('paidAt', 'Payment date cannot be in the future');

    const fromOfficeAccount = e.requestType === 'EXPENSE' && e.paymentSource === 'USER_ACCOUNT';
    const accountId = fromOfficeAccount ? e.bankAccountId : input.bankAccountId;
    if (!accountId) throw fieldError('bankAccountId', 'Choose the company account the payment was made from');
    const account = await tx.bankAccount.findUnique({ where: { id: accountId } });
    if (!account) throw fieldError('bankAccountId', 'Account not found');
    if (!fromOfficeAccount && (account.type !== 'COMPANY' || !account.isActive)) {
      throw fieldError('bankAccountId', 'Choose an active company account');
    }

    const bumped = await tx.expense.updateMany({
      where: { id: expenseId, version: input.version, status: 'APPROVED' },
      data: { status: 'PAID', paidAt, version: { increment: 1 } },
    });
    if (bumped.count !== 1) throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');

    const payment = await tx.payment.create({
      data: {
        expenseId,
        paidAt,
        bankAccountId: account.id,
        bankName: account.bankName,
        accountRef: account.accountNumber,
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
        bankAccountId: account.id,
        bankName: payment.bankName,
        accountRef: payment.accountRef,
        slipOrTxnNo: payment.slipOrTxnNo,
        amount: payment.amount.toFixed(2),
      },
    });
  });
  events.emit('expense.paid', { expenseId, actorId: auth.user.id });
}
