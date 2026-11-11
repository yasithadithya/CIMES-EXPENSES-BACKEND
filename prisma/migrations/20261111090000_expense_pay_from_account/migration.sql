-- Desktop expense entry (Nov 2026): an expense may name the company account that will pay it.
-- Only a plan for the payment; balances still count the payment's own bankAccountId.
ALTER TABLE "Expense" ADD COLUMN "payFromAccountId" UUID;
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_payFromAccountId_fkey" FOREIGN KEY ("payFromAccountId") REFERENCES "BankAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
