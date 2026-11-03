-- USD company accounts (Nov 2026). Company accounts can hold USD; requests carry a currency and an
-- LKR rate so approval bands, reports and LKR balances keep working in LKR. Rates are LKR per 1 USD.

-- Accounts: currency of the account (opening balance and ledger are in it).
ALTER TABLE "BankAccount" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'LKR';

-- Requests: rate and LKR equivalent. Existing rows are all LKR.
ALTER TABLE "Expense" ADD COLUMN "exchangeRate" DECIMAL(12,4);
ALTER TABLE "Expense" ADD COLUMN "amountLkr" DECIMAL(14,2);
UPDATE "Expense" SET "amountLkr" = "amount";
ALTER TABLE "Expense" ALTER COLUMN "amountLkr" SET NOT NULL;

-- Payments: amount is in the paying account's currency; keep the rate and the LKR value.
ALTER TABLE "Payment" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'LKR';
ALTER TABLE "Payment" ADD COLUMN "exchangeRate" DECIMAL(12,4);
ALTER TABLE "Payment" ADD COLUMN "amountLkr" DECIMAL(14,2);
UPDATE "Payment" SET "amountLkr" = "amount";
ALTER TABLE "Payment" ALTER COLUMN "amountLkr" SET NOT NULL;

ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_currency_check" CHECK ("currency" IN ('LKR', 'USD'));
ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_usd_company_only" CHECK ("currency" = 'LKR' OR "type" = 'COMPANY');
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_currency_check" CHECK ("currency" IN ('LKR', 'USD'));
