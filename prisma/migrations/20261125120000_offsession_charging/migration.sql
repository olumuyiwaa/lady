-- Saved payment method (with consent) and off-session charge on completion.
ALTER TABLE "Customer" ADD COLUMN "offSessionConsentAt" TIMESTAMP(3),
ADD COLUMN "paymentMethodType" TEXT,
ADD COLUMN "paymentMethodBrand" TEXT,
ADD COLUMN "paymentMethodLast4" TEXT;

ALTER TABLE "Booking" ADD COLUMN "autoChargeIntentId" TEXT,
ADD COLUMN "autoChargeStatus" TEXT,
ADD COLUMN "autoChargeAttemptedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Booking_autoChargeIntentId_key" ON "Booking"("autoChargeIntentId");
