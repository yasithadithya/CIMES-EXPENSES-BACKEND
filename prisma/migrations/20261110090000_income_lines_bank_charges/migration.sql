-- Project income, split (bulk) expenses and automatic bank charges (Nov 2026).
-- INCOME: money received for a project into an account; posted (PAID) on final approval.
-- ExpenseLine: how a request is split over projects and categories (every request has at least one line).
-- parentExpenseId / bankCharge / transferCharge: bank fees posted automatically with a payment or transfer.

ALTER TYPE "RequestType" ADD VALUE IF NOT EXISTS 'INCOME';
ALTER TYPE "RuleRequestType" ADD VALUE IF NOT EXISTS 'INCOME' BEFORE 'ANY';
ALTER TYPE "CategoryKind" ADD VALUE IF NOT EXISTS 'INCOME';

CREATE TABLE "ExpenseLine" (
    "id" UUID NOT NULL,
    "expenseId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "projectId" UUID,
    "categoryId" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "amountLkr" DECIMAL(14,2) NOT NULL,
    "note" TEXT,

    CONSTRAINT "ExpenseLine_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ExpenseLine_expenseId_idx" ON "ExpenseLine"("expenseId");
CREATE INDEX "ExpenseLine_projectId_idx" ON "ExpenseLine"("projectId");
CREATE INDEX "ExpenseLine_categoryId_idx" ON "ExpenseLine"("categoryId");
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ExpenseLine" ADD CONSTRAINT "ExpenseLine_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ExpenseCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One line per existing request (all types), so every row has at least one line.
INSERT INTO "ExpenseLine" ("id", "expenseId", "lineNo", "projectId", "categoryId", "amount", "amountLkr")
SELECT gen_random_uuid(), "id", 1, "projectId", "categoryId", "amount", "amountLkr" FROM "Expense";

ALTER TABLE "Expense" ADD COLUMN "bankCharge" DECIMAL(14,2),
ADD COLUMN "parentExpenseId" UUID;
CREATE INDEX "Expense_parentExpenseId_idx" ON "Expense"("parentExpenseId");
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_parentExpenseId_fkey" FOREIGN KEY ("parentExpenseId") REFERENCES "Expense"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BankAccount" ADD COLUMN "transferCharge" DECIMAL(14,2);
