import { Prisma, type BankAccount, type Expense } from '@prisma/client';
import type { Tx } from '../../core/db';
import { BusinessRuleError } from '../../core/http';
import { recordAudit, type AuditActor } from '../audit';
import { BASE_CURRENCY, toLkr } from './currency';
import { buildLines, syncLines } from './expenses/lines';
import { generateReference } from './references/service';

/** Category every automatic bank charge is booked under. */
export const BANK_CHARGE_CATEGORY_CODE = 'ADJ-CHG';

export interface BankChargeInput {
  /** The payment (expense / top-up) or transfer the bank charged for. */
  parent: Pick<Expense, 'id' | 'referenceNo'>;
  /** The account the fee was taken from: the paying account, or a transfer's sending account. */
  account: BankAccount;
  /** In the account's currency. */
  amount: Prisma.Decimal | string;
  /** LKR per 1 USD, from the parent. Needed when the account is not LKR. */
  rate: Prisma.Decimal | null;
  /** Bank statement day of the charge. */
  expenseDate: Date;
  /** When it left the account (same moment as the parent). */
  paidAt: Date;
  /** Shown as "raised by": whoever ticked the charge box. */
  submittedById: string;
  actor: AuditActor;
}

/**
 * Posts the bank's fee for a payment or transfer as a linked "Bank charges" money-out entry on the
 * account the fee was taken from. It is created already posted (PAID): no separate approval, its own
 * reference number. Being an ordinary debit adjustment, balances, statements, spend reports and the
 * Bank charges report pick it up without further changes.
 */
export async function postBankCharge(tx: Tx, input: BankChargeInput): Promise<Expense> {
  const { account, parent } = input;
  const category = await tx.expenseCategory.findUnique({ where: { code: BANK_CHARGE_CATEGORY_CODE } });
  if (!category || !category.isActive || category.kind !== 'ADJUSTMENT') {
    throw new BusinessRuleError(
      `The bank charge cannot be recorded: the "Bank charges" adjustment category (${BANK_CHARGE_CATEGORY_CODE}) is missing or inactive. Ask an administrator to add it.`,
    );
  }
  const amount = new Prisma.Decimal(input.amount);
  const foreign = account.currency !== BASE_CURRENCY;
  if (foreign && !input.rate)
    throw new BusinessRuleError(`A conversion rate is needed to record a bank charge in ${account.currency}`);
  const exchangeRate = foreign ? input.rate : null;
  const amountLkr = toLkr(amount, account.currency, exchangeRate);
  const now = new Date();
  const facts = {
    requestType: 'ADJUSTMENT' as const,
    scope: 'GENERAL' as const,
    categoryId: category.id,
    projectId: null,
  };
  const { referenceNo } = await generateReference(tx, facts, now);

  const charge = await tx.expense.create({
    data: {
      ...facts,
      paymentSource: account.type === 'USER' ? 'USER_ACCOUNT' : 'MAIN_ACCOUNT',
      bankAccountId: account.id,
      adjustmentDirection: 'DEBIT',
      expenseDate: input.expenseDate,
      amount,
      currency: account.currency,
      exchangeRate,
      amountLkr,
      description: `Bank charge for ${parent.referenceNo ?? 'payment'}`,
      payeeName: account.bankName,
      payeeDetails: `${account.name} · ${account.accountNumber}`,
      status: 'PAID',
      submittedById: input.submittedById,
      submittedAt: now,
      approvedAt: now,
      paidAt: input.paidAt,
      referenceNo,
      parentExpenseId: parent.id,
    },
  });
  await syncLines(
    tx,
    charge.id,
    buildLines(
      [{ projectId: null, categoryId: category.id, amount }],
      account.currency,
      exchangeRate,
      amountLkr,
    ),
  );
  await recordAudit(tx, {
    ...input.actor,
    action: 'expense.bankCharge.posted',
    entityType: 'Expense',
    entityId: charge.id,
    after: {
      status: 'PAID',
      referenceNo,
      parentExpenseId: parent.id,
      parentReferenceNo: parent.referenceNo,
      bankAccountId: account.id,
      amount: amount.toFixed(2),
      currency: account.currency,
      exchangeRate: exchangeRate?.toFixed(4) ?? null,
      amountLkr: amountLkr.toFixed(2),
    },
  });
  return charge;
}
