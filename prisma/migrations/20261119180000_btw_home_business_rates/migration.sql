-- Two standard BTW rates: homes 9% (vatRateBps) and businesses 12% (vatRateBusinessBps).
-- Prices are VAT-inclusive, so no quoted or charged amount changes; only the BTW
-- share shown on new quotes and invoices. Issued invoices keep their own rate.

-- AlterTable
ALTER TABLE "Business" ALTER COLUMN "vatRateBps" SET DEFAULT 900;
ALTER TABLE "Business" ADD COLUMN "vatRateBusinessBps" INTEGER NOT NULL DEFAULT 1200;

-- Businesses still on the old 21% default move to the new home rate.
-- Anything else was chosen on purpose and is left alone.
UPDATE "Business" SET "vatRateBps" = 900 WHERE "vatRateBps" = 2100;
