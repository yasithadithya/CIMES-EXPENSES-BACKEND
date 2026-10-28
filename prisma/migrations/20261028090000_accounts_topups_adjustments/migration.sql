-- Client feedback (Oct 2026): Advance / Reimbursement replaced by an account-based model.
-- Expenses are paid from a user's office account or a company main account; office accounts are
-- topped up (TOP_UP) and corrected (ADJUSTMENT). Demo transactional data is wiped (agreed with the client).

-- 1) Wipe demo expense data (users, roles, projects and categories are kept).
DELETE FROM "File" WHERE "ownerType" IN ('EXPENSE', 'PAYMENT');
DELETE FROM "Notification" WHERE "type" LIKE 'expense.%';
DELETE FROM "Payment";
DELETE FROM "ExpenseApprovalStep";
DELETE FROM "Expense";
DELETE FROM "ApprovalRuleLevel";
DELETE FROM "ApprovalRule";
DELETE FROM "ReferenceFormat";
DELETE FROM "ReferenceSequence";

-- 2) New request types.
ALTER TYPE "RequestType" RENAME TO "RequestType_old";
CREATE TYPE "RequestType" AS ENUM ('EXPENSE', 'TOP_UP', 'ADJUSTMENT');
ALTER TABLE "Expense" ALTER COLUMN "requestType" TYPE "RequestType" USING ('EXPENSE'::"RequestType");
ALTER TABLE "ReferenceFormat" ALTER COLUMN "requestType" TYPE "RequestType" USING (NULL::"RequestType");
DROP TYPE "RequestType_old";

ALTER TYPE "RuleRequestType" RENAME TO "RuleRequestType_old";
CREATE TYPE "RuleRequestType" AS ENUM ('EXPENSE', 'TOP_UP', 'ADJUSTMENT', 'ANY');
ALTER TABLE "ApprovalRule" ALTER COLUMN "requestType" DROP DEFAULT;
ALTER TABLE "ApprovalRule" ALTER COLUMN "requestType" TYPE "RuleRequestType" USING ('ANY'::"RuleRequestType");
ALTER TABLE "ApprovalRule" ALTER COLUMN "requestType" SET DEFAULT 'ANY';
DROP TYPE "RuleRequestType_old";

CREATE TYPE "PaymentSource" AS ENUM ('USER_ACCOUNT', 'MAIN_ACCOUNT');
CREATE TYPE "AdjustmentDirection" AS ENUM ('DEBIT', 'CREDIT');
CREATE TYPE "BankAccountType" AS ENUM ('USER', 'COMPANY');
CREATE TYPE "CategoryKind" AS ENUM ('EXPENSE', 'TOP_UP', 'ADJUSTMENT');

-- 3) Bank accounts.
CREATE TABLE "BankAccount" (
    "id" UUID NOT NULL,
    "type" "BankAccountType" NOT NULL,
    "name" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "branch" TEXT,
    "accountNumber" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "openingBalance" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "openingDate" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankAccount_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BankAccount_accountNumber_key" ON "BankAccount"("accountNumber");
CREATE INDEX "BankAccount_type_isActive_idx" ON "BankAccount"("type", "isActive");

CREATE TABLE "BankAccountAssignment" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unassignedAt" TIMESTAMP(3),
    "assignedById" UUID,

    CONSTRAINT "BankAccountAssignment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BankAccountAssignment_accountId_unassignedAt_idx" ON "BankAccountAssignment"("accountId", "unassignedAt");
CREATE INDEX "BankAccountAssignment_userId_unassignedAt_idx" ON "BankAccountAssignment"("userId", "unassignedAt");
-- A user can hold only one office account at a time.
CREATE UNIQUE INDEX "BankAccountAssignment_one_open_per_user" ON "BankAccountAssignment"("userId") WHERE "unassignedAt" IS NULL;
ALTER TABLE "BankAccountAssignment" ADD CONSTRAINT "BankAccountAssignment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BankAccountAssignment" ADD CONSTRAINT "BankAccountAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4) Expense / payment / category columns.
ALTER TABLE "Expense" ADD COLUMN "paymentSource" "PaymentSource" NOT NULL,
ADD COLUMN "bankAccountId" UUID,
ADD COLUMN "adjustmentDirection" "AdjustmentDirection";
CREATE INDEX "Expense_bankAccountId_status_idx" ON "Expense"("bankAccountId", "status");
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD COLUMN "bankAccountId" UUID;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ExpenseCategory" ADD COLUMN "kind" "CategoryKind" NOT NULL DEFAULT 'EXPENSE';

-- 5) New permissions, granted once to the system roles (admins can change them afterwards).
INSERT INTO "Permission" ("key", "label", "group", "createdAt", "updatedAt") VALUES
  ('account.manage', 'Manage bank accounts, raise top-ups and company-account adjustments', 'Accounts', NOW(), NOW()),
  ('account.view.all', 'View all office account summaries', 'Accounts', NOW(), NOW())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionKey")
SELECT r."id", p.k FROM "Role" r
JOIN (VALUES ('Super Admin', 'account.manage'), ('Super Admin', 'account.view.all'),
             ('Finance', 'account.manage'), ('Finance', 'account.view.all'),
             ('Director', 'account.view.all')) AS p(role, k) ON p.role = r."name"
ON CONFLICT DO NOTHING;
