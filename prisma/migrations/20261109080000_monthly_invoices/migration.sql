-- A company's monthly invoice has no single booking: bookingId becomes optional.
ALTER TABLE "Invoice" ALTER COLUMN "bookingId" DROP NOT NULL;
ALTER TABLE "Invoice" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'BOOKING';
ALTER TABLE "Invoice" ADD COLUMN "periodMonth" TEXT;

-- At most one monthly invoice per company and month (NULL periodMonth never collides).
CREATE UNIQUE INDEX "Invoice_businessId_customerId_periodMonth_key" ON "Invoice"("businessId", "customerId", "periodMonth");

-- The visits a monthly invoice bills.
ALTER TABLE "Booking" ADD COLUMN "monthlyInvoiceId" TEXT;
CREATE INDEX "Booking_monthlyInvoiceId_idx" ON "Booking"("monthlyInvoiceId");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_monthlyInvoiceId_fkey" FOREIGN KEY ("monthlyInvoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
