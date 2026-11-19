-- Property fields (priced counts / choices on the booking form) and add-on quantities.
-- Hand-written to match `prisma migrate diff` output.

-- CreateEnum
CREATE TYPE "PropertyFieldType" AS ENUM ('COUNT', 'CHOICE');

-- AlterTable
ALTER TABLE "ServiceAddOn" ADD COLUMN     "maxQuantity" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "PropertyField" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "helpText" TEXT,
    "type" "PropertyFieldType" NOT NULL DEFAULT 'COUNT',
    "unitPriceCents" INTEGER NOT NULL DEFAULT 0,
    "unitMinutes" INTEGER NOT NULL DEFAULT 0,
    "minValue" INTEGER NOT NULL DEFAULT 0,
    "maxValue" INTEGER NOT NULL DEFAULT 20,
    "defaultValue" INTEGER NOT NULL DEFAULT 1,
    "options" JSONB,
    "required" BOOLEAN NOT NULL DEFAULT true,
    "serviceIds" TEXT[],
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PropertyField_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PropertyField_businessId_isActive_sortOrder_idx" ON "PropertyField"("businessId", "isActive", "sortOrder");

-- AddForeignKey
ALTER TABLE "PropertyField" ADD CONSTRAINT "PropertyField_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
