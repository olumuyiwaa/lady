-- When an invoice or credit note was last emailed to the customer, and to which address.
ALTER TABLE "Invoice" ADD COLUMN "emailedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "emailedTo" TEXT;
