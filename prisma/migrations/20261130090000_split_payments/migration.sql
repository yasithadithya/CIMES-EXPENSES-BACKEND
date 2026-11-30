-- Split payments (Nov 2026): an expense can be paid in parts, from different accounts.
-- Each part is its own Payment. The expense is PARTIALLY_PAID until the parts add up to its amount.

ALTER TYPE "ExpenseStatus" ADD VALUE IF NOT EXISTS 'PARTIALLY_PAID' BEFORE 'PAID';

DROP INDEX "Payment_expenseId_key";
CREATE INDEX "Payment_expenseId_idx" ON "Payment"("expenseId");
CREATE INDEX "Payment_bankAccountId_idx" ON "Payment"("bankAccountId");

ALTER TABLE "Payment" ADD COLUMN "requestAmount" DECIMAL(14,2);
UPDATE "Payment" p SET "requestAmount" = e."amount" FROM "Expense" e WHERE e."id" = p."expenseId";
ALTER TABLE "Payment" ALTER COLUMN "requestAmount" SET NOT NULL;

ALTER TABLE "Expense" ADD COLUMN "paidAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN "paidAmountLkr" DECIMAL(14,2) NOT NULL DEFAULT 0;
UPDATE "Expense" e SET "paidAmount" = e."amount", "paidAmountLkr" = e."amountLkr"
FROM "Payment" p WHERE p."expenseId" = e."id";

-- Balances now count expense payments by the account on the payment (office accounts too): keep today's balances.
UPDATE "Payment" p SET "bankAccountId" = e."bankAccountId"
FROM "Expense" e
WHERE e."id" = p."expenseId" AND p."bankAccountId" IS DISTINCT FROM e."bankAccountId"
  AND e."requestType" = 'EXPENSE' AND e."paymentSource" = 'USER_ACCOUNT';
