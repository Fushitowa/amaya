-- 057: Ledger balance cache, so account balances stop rescanning the whole ledger.
--
-- view_account_balances used to SUM every journal line on every read (shift open and close, the
-- balance sheet), a cost that grows with the ledger forever. Now a background job in the API
-- (api/src/utils/ledgerBalanceCache.js, about once a minute) folds finished lines into
-- ledger_balance_cache, and the view adds only the lines posted since the last fold: about 52 cache
-- rows plus a minute or two of new lines, whatever the size of the ledger.
--
-- Nothing on the write path changes. Postings never touch the cache, so a sale and a restock cannot
-- block or deadlock on a shared balance row. (Updating per-account rows from an INSERT trigger
-- would make them lock 1010 and 1050 in opposite orders.)
--
-- The app only ever appends journal lines. The triggers below keep the cache exact if an
-- already-folded line is corrected or deleted by hand (the test suite cleans up this way).
-- TRUNCATE skips triggers: after truncating journal_entry_lines, also empty ledger_balance_cache
-- and set folded_through_line_id back to 0.

CREATE TABLE IF NOT EXISTS ledger_balance_cache (
  account_id BIGINT UNSIGNED NOT NULL,
  total_debit DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  total_credit DECIMAL(18,2) NOT NULL DEFAULT 0.00,
  PRIMARY KEY (account_id),
  CONSTRAINT fk_ledger_balance_cache_account FOREIGN KEY (account_id) REFERENCES chart_of_accounts (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row: every journal line with id <= folded_through_line_id is already in ledger_balance_cache.
CREATE TABLE IF NOT EXISTS ledger_balance_cache_state (
  id TINYINT UNSIGNED NOT NULL,
  folded_through_line_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO ledger_balance_cache_state (id, folded_through_line_id) VALUES (1, 0);

DROP TRIGGER IF EXISTS trg_jel_balance_cache_delete;
CREATE TRIGGER trg_jel_balance_cache_delete AFTER DELETE ON journal_entry_lines FOR EACH ROW
  UPDATE ledger_balance_cache
     SET total_debit = total_debit - OLD.debit,
         total_credit = total_credit - OLD.credit
   WHERE account_id = OLD.account_id
     AND OLD.id <= (SELECT folded_through_line_id FROM ledger_balance_cache_state WHERE id = 1);

DROP TRIGGER IF EXISTS trg_jel_balance_cache_update_old;
CREATE TRIGGER trg_jel_balance_cache_update_old AFTER UPDATE ON journal_entry_lines FOR EACH ROW
  UPDATE ledger_balance_cache
     SET total_debit = total_debit - OLD.debit,
         total_credit = total_credit - OLD.credit
   WHERE account_id = OLD.account_id
     AND OLD.id <= (SELECT folded_through_line_id FROM ledger_balance_cache_state WHERE id = 1);

DROP TRIGGER IF EXISTS trg_jel_balance_cache_update_new;
CREATE TRIGGER trg_jel_balance_cache_update_new AFTER UPDATE ON journal_entry_lines FOR EACH ROW
  INSERT INTO ledger_balance_cache (account_id, total_debit, total_credit)
  SELECT NEW.account_id, NEW.debit, NEW.credit
    FROM ledger_balance_cache_state
   WHERE id = 1 AND NEW.id <= folded_through_line_id
  ON DUPLICATE KEY UPDATE
    total_debit = total_debit + VALUES(total_debit),
    total_credit = total_credit + VALUES(total_credit);

-- Same name and columns as before, so every reader keeps working unchanged.
CREATE OR REPLACE VIEW view_account_balances AS
SELECT
    coa.id,
    coa.account_code,
    coa.account_name,
    coa.account_category,
    coa.normal_balance,
    COALESCE(totals.total_debit, 0.00) AS total_debits,
    COALESCE(totals.total_credit, 0.00) AS total_credits,
    CASE
        WHEN coa.normal_balance = 'debit'
            THEN COALESCE(totals.total_debit, 0.00) - COALESCE(totals.total_credit, 0.00)
        ELSE
            COALESCE(totals.total_credit, 0.00) - COALESCE(totals.total_debit, 0.00)
    END AS current_balance
FROM chart_of_accounts coa
LEFT JOIN (
    SELECT parts.account_id, SUM(parts.debit) AS total_debit, SUM(parts.credit) AS total_credit
      FROM (
        SELECT cache.account_id, cache.total_debit AS debit, cache.total_credit AS credit
          FROM ledger_balance_cache cache
        UNION ALL
        SELECT jel.account_id, jel.debit, jel.credit
          FROM journal_entry_lines jel
         WHERE jel.id > COALESCE((SELECT state.folded_through_line_id FROM ledger_balance_cache_state state WHERE state.id = 1), 0)
      ) parts
     GROUP BY parts.account_id
) totals ON totals.account_id = coa.id;
