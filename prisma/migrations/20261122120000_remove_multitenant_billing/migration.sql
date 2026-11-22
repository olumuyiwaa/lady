-- Tod Cleaning Services is a single business: there is no platform billing and no
-- business suspension. Removes the subscription tables, the ledger rows and column
-- that pointed at them, and Business.isActive.

-- Ledger: subscription rows were the business paying the platform.
DELETE FROM "Transaction" WHERE "type" = 'SUBSCRIPTION';
ALTER TABLE "Transaction" DROP COLUMN "platformInvoiceId";

-- Postgres cannot drop one enum value, so the type is recreated without SUBSCRIPTION.
CREATE TYPE "TransactionType_new" AS ENUM ('BOOKING_PAYMENT', 'DEPOSIT', 'TIP', 'REFUND', 'DISPUTE', 'CLEANER_PAYOUT');
ALTER TABLE "Transaction" ALTER COLUMN "type" TYPE "TransactionType_new" USING ("type"::text::"TransactionType_new");
DROP TYPE "TransactionType";
ALTER TYPE "TransactionType_new" RENAME TO "TransactionType";

-- Platform billing tables (children first).
DROP TABLE "PlatformInvoice";
DROP TABLE "BusinessSubscription";
DROP TABLE "SubscriptionPlan";
DROP TYPE "SubscriptionStatus";

-- Suspension switch.
ALTER TABLE "Business" DROP COLUMN "isActive";
