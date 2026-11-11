import { Prisma } from '@prisma/client';
import type { AuthContext } from '../../../core/auth';
import { prisma } from '../../../core/db';
import { events } from '../../../core/events';
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  fieldError,
} from '../../../core/http';
import { actorFrom, recordAudit } from '../../audit';
import { syncAttachments } from '../../files';
import { postBankCharge } from '../bankCharges';
import { BASE_CURRENCY, convert, needsRate, rateRequired, toLkr } from '../currency';
import { relkrLines } from '../expenses/lines';
import { canPay } from '../expenses/service';

export const PAYMENT_OWNER = 'PAYMENT';

// Several round trips (payment, lines, bank charge, reference number): allow more than the 5 s default.
const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 };

/** Colombo calendar day (YYYY-MM-DD) of a timestamp. */
function colomboDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(d);
}

export interface PaymentInput {
  version: number;
  paidAt: string;
  /** Company account the money left from. Ignored for office-account expenses (their own account is used). */
  bankAccountId?: string | null;
  slipOrTxnNo: string;
  /** The approved amount, in the request currency (confirmation). */
  amount: string;
  /** LKR per 1 USD; see `needsRate`. */
  exchangeRate?: string | null;
  /** What left the account in its own currency, if the payer wants to match the bank statement to the cent. */
  accountAmount?: string | null;
  slipFileId?: string | null;
  /**
   * The bank's fee for this payment, in the paying account's currency. Posted as a linked "Bank charges"
   * money-out entry on the paying account, together with the payment.
   */
  bankCharge?: string | null;
}

/**
 * Records the (single, full) payment of an APPROVED expense or top-up → PAID.
 * - Office-account expense: paid from that account, recorded by the submitter (or Finance).
 * - Company-account expense / top-up: Finance chooses the company account it was paid from.
 * Currency: the payment is stored in the paying account's currency. When it differs from the request
 * currency (e.g. an LKR top-up sent from a USD account) the rate converts it. For USD requests the
 * actual rate also replaces the request's estimate, so its LKR value matches the bank (the request's
 * lines are re-based to the new LKR value).
 * A bank charge, when given, is posted on the paying account as a linked debit adjustment.
 */
export async function recordPayment(
  auth: AuthContext,
  expenseId: string,
  input: PaymentInput,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!e) throw new NotFoundError('Expense not found');
    if (e.requestType === 'ADJUSTMENT' || e.requestType === 'TRANSFER' || e.requestType === 'INCOME') {
      const what = { ADJUSTMENT: 'Adjustments', TRANSFER: 'Transfers', INCOME: 'Income entries' }[
        e.requestType
      ];
      throw new BusinessRuleError(`${what} are posted when approved; there is no payment to record`);
    }
    if (e.status !== 'APPROVED') throw new BusinessRuleError('Only approved requests can be paid');
    if (!canPay(auth, e)) throw new ForbiddenError('You are not allowed to record this payment');
    if (e.version !== input.version)
      throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    if (!new Prisma.Decimal(input.amount).equals(e.amount)) {
      throw fieldError('amount', `Payment amount must equal the approved amount (${e.amount.toFixed(2)})`);
    }
    const paidAt = new Date(input.paidAt);
    if (paidAt.getTime() > Date.now() + 5 * 60_000)
      throw fieldError('paidAt', 'Payment date cannot be in the future');

    const fromOfficeAccount = e.requestType === 'EXPENSE' && e.paymentSource === 'USER_ACCOUNT';
    // A company-account expense raised on the desktop names the account that pays it.
    const accountId = fromOfficeAccount ? e.bankAccountId : (e.payFromAccountId ?? input.bankAccountId);
    if (!accountId) throw fieldError('bankAccountId', 'Choose the company account the payment was made from');
    const account = await tx.bankAccount.findUnique({ where: { id: accountId } });
    if (!account) throw fieldError('bankAccountId', 'Account not found');
    if (!fromOfficeAccount && (account.type !== 'COMPANY' || !account.isActive)) {
      throw fieldError('bankAccountId', 'Choose an active company account');
    }

    let rate: Prisma.Decimal | null = null;
    if (needsRate(e.currency, account.currency)) {
      if (!input.exchangeRate) throw fieldError('exchangeRate', 'Enter the conversion rate (LKR per 1 USD)');
      rate = new Prisma.Decimal(input.exchangeRate);
    }
    let debited = convert(e.amount, e.currency, account.currency, rate);
    if (input.accountAmount && rateRequired(e.currency, account.currency)) {
      // Accept the bank's figure when it only differs by rounding.
      const given = new Prisma.Decimal(input.accountAmount);
      if (given.minus(debited).abs().greaterThan('0.01')) {
        throw fieldError('accountAmount', `Should be ${account.currency} ${debited.toFixed(2)} at this rate`);
      }
      debited = given;
    }
    const amountLkr = account.currency === BASE_CURRENCY ? debited : toLkr(e.amount, e.currency, rate);

    const bumped = await tx.expense.updateMany({
      where: { id: expenseId, version: input.version, status: 'APPROVED' },
      data: {
        status: 'PAID',
        paidAt,
        version: { increment: 1 },
        // USD requests take the actual rate. LKR requests keep their amount (amountLkr = amount).
        ...(e.currency !== BASE_CURRENCY && rate ? { exchangeRate: rate, amountLkr } : {}),
      },
    });
    if (bumped.count !== 1)
      throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    // The request's LKR value moved to the actual rate: its lines follow, still summing to it.
    if (e.currency !== BASE_CURRENCY && rate)
      await relkrLines(tx, { id: e.id, currency: e.currency, exchangeRate: rate, amountLkr });

    const payment = await tx.payment.create({
      data: {
        expenseId,
        paidAt,
        bankAccountId: account.id,
        bankName: account.bankName,
        accountRef: account.accountNumber,
        slipOrTxnNo: input.slipOrTxnNo,
        amount: debited,
        currency: account.currency,
        exchangeRate: rate,
        amountLkr,
        slipFileId: input.slipFileId ?? null,
        recordedById: auth.user.id,
      },
    });
    if (input.slipFileId) {
      await syncAttachments(tx, {
        ownerType: PAYMENT_OWNER,
        ownerId: payment.id,
        fileIds: [input.slipFileId],
        uploaderId: auth.user.id,
        kinds: ['PAYMENT_SLIP'],
      });
    }
    const charge = input.bankCharge
      ? await postBankCharge(tx, {
          parent: e,
          account,
          amount: input.bankCharge,
          rate,
          expenseDate: new Date(`${colomboDay(paidAt)}T00:00:00Z`),
          paidAt,
          submittedById: auth.user.id,
          actor: actorFrom(auth),
        })
      : null;
    await recordAudit(tx, {
      ...actorFrom(auth),
      action: 'expense.paid',
      entityType: 'Expense',
      entityId: expenseId,
      before: {
        status: e.status,
        ...(e.exchangeRate
          ? { exchangeRate: e.exchangeRate.toFixed(4), amountLkr: e.amountLkr.toFixed(2) }
          : {}),
      },
      after: {
        status: 'PAID',
        referenceNo: e.referenceNo,
        paidAt: paidAt.toISOString(),
        bankAccountId: account.id,
        bankName: payment.bankName,
        accountRef: payment.accountRef,
        slipOrTxnNo: payment.slipOrTxnNo,
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
        exchangeRate: rate?.toFixed(4) ?? null,
        amountLkr: amountLkr.toFixed(2),
        ...(charge
          ? { bankCharge: charge.amount.toFixed(2), bankChargeReferenceNo: charge.referenceNo }
          : {}),
      },
    });
  }, TX_OPTIONS);
  events.emit('expense.paid', { expenseId, actorId: auth.user.id });
}
