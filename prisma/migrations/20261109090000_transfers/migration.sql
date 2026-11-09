-- Account-to-account transfers (Nov 2026). One TRANSFER request moves money out of `fromAccountId`
-- (amount / currency, in that account's currency) and into `bankAccountId` (toAmount, in its currency).
-- Posted (PAID) on final approval, like adjustments. Replaces pairs of money-out / money-in adjustments.

ALTER TYPE "RequestType" ADD VALUE IF NOT EXISTS 'TRANSFER';
ALTER TYPE "RuleRequestType" ADD VALUE IF NOT EXISTS 'TRANSFER' BEFORE 'ANY';
ALTER TYPE "CategoryKind" ADD VALUE IF NOT EXISTS 'TRANSFER';

ALTER TABLE "Expense" ADD COLUMN "fromAccountId" UUID,
ADD COLUMN "toAmount" DECIMAL(14,2);
CREATE INDEX "Expense_fromAccountId_status_idx" ON "Expense"("fromAccountId", "status");
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_fromAccountId_fkey" FOREIGN KEY ("fromAccountId") REFERENCES "BankAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
