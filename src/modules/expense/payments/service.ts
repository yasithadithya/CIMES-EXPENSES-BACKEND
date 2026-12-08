import { Prisma, type BankAccountType } from '@prisma/client';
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
import { availableBalance, currentAccountOf } from '../accounts/service';
import { postBankCharge } from '../bankCharges';
import { BASE_CURRENCY, convert, needsRate, rateRequired, toLkr } from '../currency';
import { relkrLines } from '../expenses/lines';
import { formatLkr } from '../format';
import { PAYABLE_STATUSES, canPay } from '../expenses/service';
import { vatOf } from '../vat';

export const PAYMENT_OWNER = 'PAYMENT';

// Several round trips (payment, lines, bank charge, reference number): allow more than the 5 s default.
const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 };

/** The account that paid most of the request (in LKR); on a tie, the one it was raised on, else the latest. */
function bookedAccount(
  parts: { account: { id: string; type: BankAccountType }; amountLkr: Prisma.Decimal }[],
  raisedOn: string | null,
) {
  const totals = new Map<string, { account: (typeof parts)[number]['account']; total: Prisma.Decimal }>();
  for (const p of parts) {
    const before = totals.get(p.account.id)?.total ?? new Prisma.Decimal(0);
    totals.set(p.account.id, { account: p.account, total: before.plus(p.amountLkr) });
  }
  return [...totals.values()].reduce((best, t) => {
    if (t.total.equals(best.total)) return best.account.id === raisedOn ? best : t;
    return t.total.greaterThan(best.total) ? t : best;
  }).account;
}

/** Colombo calendar day (YYYY-MM-DD) of a timestamp. */
function colomboDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(d);
}

export interface PaymentInput {
  version: number;
  paidAt: string;
  /**
   * Account the money left from. Expenses: Finance may choose any office or company account; an office
   * account holder always pays from their own office account. Top-ups: a company account.
   */
  bankAccountId?: string | null;
  slipOrTxnNo: string;
  /** What this payment covers, in the request currency. Expenses: up to the amount still to pay; top-ups: all of it. */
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
  /** Expenses only: the bill is a VAT bill. Its VAT (the 18% VAT inside the whole bill: bill × 18/118) is stored once, with this payment. */
  isVat?: boolean;
}

/**
 * Records a payment of an approved expense or top-up.
 * - Split payments (expenses only): an amount below what is still to pay is a part payment → PARTIALLY_PAID.
 *   The money leaves the paying account at once; the rest is recorded the same way, from any account, until
 *   the parts add up to the approved amount → PAID. Top-ups are always paid in full.
 * - Expense: Finance chooses the paying account (office or company), which may differ from the one it was
 *   raised on; once fully paid the expense moves to the paying account (the one that paid most, when split)
 *   so reports follow the money. Balances always follow each payment's own account.
 *   The submitter of an office-account expense may pay it from their own office account.
 *   Office accounts are checked against their available balance.
 * - Top-up: Finance chooses the company account it was sent from.
 * Currency: the payment is stored in the paying account's currency. When it differs from the request
 * currency (e.g. an LKR top-up sent from a USD account) the rate converts it. For USD requests the
 * actual rate also replaces the request's estimate, so its LKR value matches the bank (the request's
 * lines are re-based to the new LKR value). While part paid, the unpaid rest stays at the estimate.
 * A bank charge, when given, is posted on the paying account as a linked debit adjustment.
 * A VAT bill (expenses only) keeps its VAT with the payment, for the VAT bills report. It is part of the
 * bill, so balances and spend are unchanged.
 */
export async function recordPayment(
  auth: AuthContext,
  expenseId: string,
  input: PaymentInput,
): Promise<void> {
  const result = await prisma.$transaction(async (tx) => {
    const e = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!e) throw new NotFoundError('Expense not found');
    if (e.requestType === 'ADJUSTMENT' || e.requestType === 'TRANSFER' || e.requestType === 'INCOME') {
      const what = { ADJUSTMENT: 'Adjustments', TRANSFER: 'Transfers', INCOME: 'Income entries' }[
        e.requestType
      ];
      throw new BusinessRuleError(`${what} are posted when approved; there is no payment to record`);
    }
    if (!PAYABLE_STATUSES.includes(e.status)) throw new BusinessRuleError('Only approved requests can be paid');
    if (!canPay(auth, e)) throw new ForbiddenError('You are not allowed to record this payment');
    if (e.version !== input.version)
      throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    const isExpense = e.requestType === 'EXPENSE';
    const part = new Prisma.Decimal(input.amount);
    const due = e.amount.minus(e.paidAmount);
    if (!isExpense && !part.equals(e.amount))
      throw fieldError('amount', `Payment amount must equal the approved amount (${e.amount.toFixed(2)})`);
    if (part.lessThanOrEqualTo(0)) throw fieldError('amount', 'Enter the amount paid');
    if (part.greaterThan(due))
      throw fieldError('amount', `More than the amount still to pay (${due.toFixed(2)})`);
    const fullyPaid = part.equals(due);
    const paidAt = new Date(input.paidAt);
    if (paidAt.getTime() > Date.now() + 5 * 60_000)
      throw fieldError('paidAt', 'Payment date cannot be in the future');

    if (input.isVat && !isExpense) throw fieldError('isVat', 'Only expense bills can be marked as VAT bills');
    const earlier = await tx.payment.findMany({
      where: { expenseId },
      include: { bankAccount: { select: { id: true, type: true } } },
    });
    const earlierVat = earlier.find((p) => p.isVat);
    if (input.isVat && earlierVat)
      throw fieldError('isVat', 'The VAT of this bill is already recorded with an earlier payment');
    const finance = auth.permissions.has('expense.payment.record');
    let accountId: string | null | undefined;
    if (!isExpense) {
      // Top-up: sent from a company account.
      accountId = input.bankAccountId;
    } else if (finance) {
      // Finance may pay from any office or company account, not only the one the expense was raised on.
      accountId =
        input.bankAccountId ?? (e.paymentSource === 'USER_ACCOUNT' ? e.bankAccountId : e.payFromAccountId);
    } else {
      // Office-account holders pay their own expenses from their own office account.
      const own = await currentAccountOf(tx, auth.user.id);
      if (!own) throw fieldError('bankAccountId', 'No office account is assigned to you. Ask Finance to pay it.');
      if (input.bankAccountId && input.bankAccountId !== own.id)
        throw new ForbiddenError('You can only pay from your own office account');
      accountId = own.id;
    }
    if (!accountId) throw fieldError('bankAccountId', 'Choose the account the payment was made from');
    const account = await tx.bankAccount.findUnique({ where: { id: accountId } });
    if (!account || !account.isActive) throw fieldError('bankAccountId', 'Account not found or inactive');
    if (!isExpense && account.type !== 'COMPANY')
      throw fieldError('bankAccountId', 'Top-ups are sent from a company account');
    const paidFromOffice = isExpense && account.type === 'USER';

    let rate: Prisma.Decimal | null = null;
    if (needsRate(e.currency, account.currency)) {
      if (!input.exchangeRate) throw fieldError('exchangeRate', 'Enter the conversion rate (LKR per 1 USD)');
      rate = new Prisma.Decimal(input.exchangeRate);
    }
    let debited = convert(part, e.currency, account.currency, rate);
    if (input.accountAmount && rateRequired(e.currency, account.currency)) {
      // Accept the bank's figure when it only differs by rounding.
      const given = new Prisma.Decimal(input.accountAmount);
      if (given.minus(debited).abs().greaterThan('0.01')) {
        throw fieldError('accountAmount', `Should be ${account.currency} ${debited.toFixed(2)} at this rate`);
      }
      debited = given;
    }
    const amountLkr = account.currency === BASE_CURRENCY ? debited : toLkr(part, e.currency, rate);

    // The expense after this payment. USD: paid parts at their actual rates, the unpaid rest at the estimate.
    const paidAmount = e.paidAmount.plus(part);
    const paidAmountLkr = e.paidAmountLkr.plus(amountLkr);
    const newAmountLkr = fullyPaid
      ? paidAmountLkr
      : paidAmountLkr.plus(toLkr(due.minus(part), e.currency, e.exchangeRate));
    // Several parts at different rates: their average. Until fully paid the request keeps its estimate.
    const effectiveRate =
      earlier.length === 0 && fullyPaid ? rate : newAmountLkr.dividedBy(e.amount).toDecimalPlaces(4);
    // VAT is on the whole bill, whichever part it is ticked on.
    const vat = input.isVat ? { vatAmount: vatOf(e.amount), vatAmountLkr: vatOf(newAmountLkr) } : null;

    // Office accounts may not go below their available balance (this expense's own reservation aside).
    if (paidFromOffice) {
      const available = await availableBalance(tx, account, e.id);
      const out = debited.plus(input.bankCharge ?? 0);
      if (out.greaterThan(available)) {
        throw new BusinessRuleError(
          `The amount${input.bankCharge ? ' and bank charge are' : ' is'} more than the available balance of ${account.name} (${formatLkr(available)}). Top up the account, pay from another one${isExpense ? ', or record a smaller part here' : ''}.`,
          { available: available.toFixed(2) },
        );
      }
    }
    // Fully paid: the expense is booked on the account that paid most of it. Until then it stays where it was
    // raised, so the unpaid rest stays committed there.
    const booked = bookedAccount(
      [
        ...earlier.flatMap((p) => (p.bankAccount ? [{ account: p.bankAccount, amountLkr: p.amountLkr }] : [])),
        { account, amountLkr },
      ],
      e.bankAccountId,
    );
    const moved =
      isExpense && fullyPaid
        ? booked.type === 'USER'
          ? { paymentSource: 'USER_ACCOUNT' as const, bankAccountId: booked.id, payFromAccountId: null }
          : { paymentSource: 'MAIN_ACCOUNT' as const, bankAccountId: null, payFromAccountId: null }
        : null;
    const accountChanged =
      !!moved &&
      (moved.paymentSource !== e.paymentSource || moved.bankAccountId !== e.bankAccountId);
    // Parts may be recorded out of order: the expense is paid on the latest payment date.
    const lastPaidAt = earlier.reduce((d, p) => (p.paidAt > d ? p.paidAt : d), paidAt);

    const bumped = await tx.expense.updateMany({
      where: { id: expenseId, version: input.version, status: e.status },
      data: {
        ...(fullyPaid ? { status: 'PAID', paidAt: lastPaidAt } : { status: 'PARTIALLY_PAID' }),
        paidAmount,
        paidAmountLkr,
        version: { increment: 1 },
        ...(moved ?? {}),
        // USD requests take the actual rate. LKR requests keep their amount (amountLkr = amount).
        ...(e.currency !== BASE_CURRENCY && rate
          ? { amountLkr: newAmountLkr, ...(fullyPaid ? { exchangeRate: effectiveRate } : {}) }
          : {}),
      },
    });
    if (bumped.count !== 1)
      throw new ConflictError('This expense was changed elsewhere. Refresh and try again.');
    // The request's LKR value moved to the actual rate: its lines follow, still summing to it.
    if (e.currency !== BASE_CURRENCY && rate)
      await relkrLines(tx, {
        id: e.id,
        currency: e.currency,
        exchangeRate: effectiveRate,
        amountLkr: newAmountLkr,
      });
    // The bill's LKR value moved: so does the VAT ticked on an earlier part.
    if (earlierVat && e.currency !== BASE_CURRENCY)
      await tx.payment.update({
        where: { id: earlierVat.id },
        data: { vatAmountLkr: vatOf(newAmountLkr) },
      });

    const payment = await tx.payment.create({
      data: {
        expenseId,
        paidAt,
        bankAccountId: account.id,
        bankName: account.bankName,
        accountRef: account.accountNumber,
        slipOrTxnNo: input.slipOrTxnNo,
        requestAmount: part,
        amount: debited,
        currency: account.currency,
        exchangeRate: rate,
        amountLkr,
        slipFileId: input.slipFileId ?? null,
        isVat: !!vat,
        vatAmount: vat?.vatAmount ?? null,
        vatAmountLkr: vat?.vatAmountLkr ?? null,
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
      action: fullyPaid ? 'expense.paid' : 'expense.partiallyPaid',
      entityType: 'Expense',
      entityId: expenseId,
      before: {
        status: e.status,
        ...(earlier.length ? { paidAmount: e.paidAmount.toFixed(2) } : {}),
        // Raised on one account, paid from another: keep where it was raised.
        ...(accountChanged ? { paymentSource: e.paymentSource, bankAccountId: e.bankAccountId } : {}),
        ...(e.exchangeRate
          ? { exchangeRate: e.exchangeRate.toFixed(4), amountLkr: e.amountLkr.toFixed(2) }
          : {}),
      },
      after: {
        status: fullyPaid ? 'PAID' : 'PARTIALLY_PAID',
        referenceNo: e.referenceNo,
        ...(accountChanged ? { paymentSource: moved.paymentSource } : {}),
        ...(earlier.length || !fullyPaid
          ? {
              requestAmount: part.toFixed(2),
              paidAmount: paidAmount.toFixed(2),
              remainingAmount: e.amount.minus(paidAmount).toFixed(2),
            }
          : {}),
        paidAt: paidAt.toISOString(),
        bankAccountId: account.id,
        bankName: payment.bankName,
        accountRef: payment.accountRef,
        slipOrTxnNo: payment.slipOrTxnNo,
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
        exchangeRate: rate?.toFixed(4) ?? null,
        amountLkr: amountLkr.toFixed(2),
        ...(vat
          ? { isVat: true, vatAmount: vat.vatAmount.toFixed(2), vatAmountLkr: vat.vatAmountLkr.toFixed(2) }
          : {}),
        ...(charge
          ? { bankCharge: charge.amount.toFixed(2), bankChargeReferenceNo: charge.referenceNo }
          : {}),
      },
    });
    return { fullyPaid, part: part.toFixed(2) };
  }, TX_OPTIONS);
  if (result.fullyPaid) events.emit('expense.paid', { expenseId, actorId: auth.user.id });
  else events.emit('expense.partiallyPaid', { expenseId, actorId: auth.user.id, part: result.part });
}
