-- Migration 056: Receipts that match the books.
-- * orders.station_name keeps which POS terminal rang up the sale, so the receipt's STATION line
--   comes from the saved order instead of one browser's local settings.
-- * Shift Gate is turned on: a cashier must open a shift before selling, so every cash sale is tied
--   to a drawer session and shows up in drawer reconciliation. Admins can still switch it off in Settings.

SET @sql_056 = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'orders' AND column_name = 'station_name') = 0,
  'ALTER TABLE orders ADD COLUMN station_name VARCHAR(80) NULL AFTER cashier_name',
  'SELECT 1'
);
PREPARE stmt_056 FROM @sql_056; EXECUTE stmt_056; DEALLOCATE PREPARE stmt_056;

ALTER TABLE business_settings
  MODIFY COLUMN enforce_shift_gate BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE business_settings SET enforce_shift_gate = TRUE;
