-- Migration 065: optional payroll deductions.
-- * contribution_split gains 'none' (SSS / PhilHealth / Pag-IBIG not deducted at all) on the setting and on each run.
-- * business_settings.accrue_thirteenth_month: the owner can switch the 13th month accrual off (1 = on, as before).
-- Existing rows keep their current values; only new choices are added.

ALTER TABLE business_settings
  MODIFY COLUMN contribution_split ENUM('per_cutoff','monthly','none') NOT NULL DEFAULT 'per_cutoff';

ALTER TABLE payroll_runs
  MODIFY COLUMN contribution_split ENUM('per_cutoff','monthly','none') NOT NULL DEFAULT 'per_cutoff';

SET @sql_065 = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'business_settings' AND column_name = 'accrue_thirteenth_month') = 0,
  "ALTER TABLE business_settings ADD COLUMN accrue_thirteenth_month TINYINT(1) NOT NULL DEFAULT 1 AFTER contribution_split",
  'SELECT 1'
);
PREPARE stmt_065 FROM @sql_065; EXECUTE stmt_065; DEALLOCATE PREPARE stmt_065;
