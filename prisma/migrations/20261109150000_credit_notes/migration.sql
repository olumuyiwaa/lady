-- Credit notes: an Invoice row of kind CREDIT_NOTE that points at the invoice it corrects.
ALTER TABLE "Invoice" ADD COLUMN "creditsInvoiceId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "creditsNumber" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "creditReason" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "creditedLines" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "Invoice" ADD COLUMN "creditedCents" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "Invoice_creditsInvoiceId_idx" ON "Invoice"("creditsInvoiceId");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_creditsInvoiceId_fkey" FOREIGN KEY ("creditsInvoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- "One monthly invoice per company and month" now holds only while the invoice is in force:
-- periodKey is cleared when it is fully credited so the month can be invoiced again.
ALTER TABLE "Invoice" ADD COLUMN "periodKey" TEXT;
UPDATE "Invoice" SET "periodKey" = "periodMonth" WHERE "kind" = 'MONTHLY';
DROP INDEX "Invoice_businessId_customerId_periodMonth_key";
CREATE UNIQUE INDEX "Invoice_businessId_customerId_periodKey_key" ON "Invoice"("businessId", "customerId", "periodKey");
