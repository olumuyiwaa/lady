-- Move the stock green defaults to the logo's navy and sky blue. Colours a
-- business chose itself are left alone.
UPDATE "BusinessBranding" SET "primaryColor" = '#20407A' WHERE "primaryColor" IN ('#15803D', '#15803d');
UPDATE "BusinessBranding" SET "accentColor" = '#38A0D8' WHERE "accentColor" IN ('#F59E0B', '#f59e0b');
