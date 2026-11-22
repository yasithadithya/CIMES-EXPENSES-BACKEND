-- VAT bills (Nov 2026): the payer ticks "This is a VAT bill" when recording a payment.
-- VAT is 18% of the bill, stored with the payment in the request currency and in LKR, for the VAT bills report.

ALTER TABLE "Payment" ADD COLUMN "isVat" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "vatAmount" DECIMAL(14,2),
ADD COLUMN "vatAmountLkr" DECIMAL(14,2);
