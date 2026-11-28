-- 058: Daily sales facts, so all-time sales figures stop re-reading every order line.
--
-- The Admin Dashboard's all-time tiles (/orders/summary), product leaderboard
-- (/reports/products?rangeKey=all) and staff panel (/reports/staff-performance?rangeKey=all) used
-- to re-read every order line, consumption, add-on and stock movement on each visit: about 17 s of
-- database work at one year of data (docs/PERFORMANCE_O1_ANALYSIS.md, 4b.1).
-- A background job in the API (api/src/services/salesFactsService.js, about once a minute) now
-- keeps one set of totals per closed Manila business day. The reports read those rows, plus a live
-- query for today and for any day that changed since the job last ran, so results stay exact.
--
-- How a day stays exact:
-- - Every code path that changes an order writes an order_status_events row in the same
--   transaction (tests/salesDayFacts.test.js pins the list). The job reads the events past
--   sales_facts_state.through_event_id and deletes the facts of the days those orders belong to,
--   then recomputes every closed day that has no sales_day_totals row. A day with no row, or with
--   an event past the watermark, is read live.
-- - Nothing on the order write path touches these tables, so a checkout, void or revert can never
--   wait or deadlock on them.
-- - Purging a menu product sets order_items.product_id to NULL. The reports apply the same change
--   to the facts when reading them (a product id that no longer exists reads as NULL).
-- - Decision D1: an item sold with no cost snapshot and no ingredient cost keeps the product cost
--   price from when its day was computed; the live query uses the current one.
--
-- After changing past orders outside the app (by hand, or in a migration), empty the facts and let
-- the job rebuild them:
--   DELETE FROM sales_fact_months; DELETE FROM sales_month_product_facts; DELETE FROM sales_month_staff_facts;
--   DELETE FROM sales_day_totals; DELETE FROM sales_day_product_facts; DELETE FROM sales_day_staff_facts;
-- Setting SALES_FACTS=off in api/.env makes every report use the live queries.

-- One row per computed closed day. A row's presence means the day's facts are complete.
CREATE TABLE IF NOT EXISTS sales_day_totals (
  business_date DATE NOT NULL,
  paid_orders INT UNSIGNED NOT NULL DEFAULT 0,
  paid_sales DECIMAL(20,4) NOT NULL DEFAULT 0,
  paid_cash_sales DECIMAL(20,4) NOT NULL DEFAULT 0,
  voided_orders INT UNSIGNED NOT NULL DEFAULT 0,
  pending_orders INT UNSIGNED NOT NULL DEFAULT 0,
  units_sold BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cogs DECIMAL(20,4) NOT NULL DEFAULT 0,
  computed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (business_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The product report's measures per day, product line, staff member, payment method and order type.
-- Text columns match order_items' collation, so grouping and filters behave like the live query.
-- DECIMAL(20,4): the source amounts have at most 4 decimals, so every stored sum is exact.
CREATE TABLE IF NOT EXISTS sales_day_product_facts (
  business_date DATE NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NULL,
  product_name_snapshot VARCHAR(160) NOT NULL,
  size_label VARCHAR(80) NOT NULL,
  category_name VARCHAR(100) NOT NULL,
  staff_id BIGINT UNSIGNED NULL,
  payment_method VARCHAR(20) NULL,
  order_type VARCHAR(20) NOT NULL,
  orders_count INT UNSIGNED NOT NULL,
  units_sold BIGINT UNSIGNED NOT NULL,
  sales DECIMAL(20,4) NOT NULL,
  addon_sales DECIMAL(20,4) NOT NULL,
  cogs DECIMAL(20,4) NOT NULL,
  recipe_cogs DECIMAL(20,4) NOT NULL,
  addon_cogs DECIMAL(20,4) NOT NULL,
  uncosted_units BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (business_date, line_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Closed calendar months whose every day has facts, rolled up per product line (no staff, payment
-- or order type), so the all-time product report sums about 120 rows a month instead of every
-- day's rows. A row in sales_fact_months means the month's rollup is complete; when one of its days
-- loses its facts, the month's rollup is deleted with it.
CREATE TABLE IF NOT EXISTS sales_month_product_facts (
  month_start DATE NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NULL,
  product_name_snapshot VARCHAR(160) NOT NULL,
  size_label VARCHAR(80) NOT NULL,
  category_name VARCHAR(100) NOT NULL,
  orders_count INT UNSIGNED NOT NULL,
  units_sold BIGINT UNSIGNED NOT NULL,
  sales DECIMAL(20,4) NOT NULL,
  addon_sales DECIMAL(20,4) NOT NULL,
  cogs DECIMAL(20,4) NOT NULL,
  recipe_cogs DECIMAL(20,4) NOT NULL,
  addon_cogs DECIMAL(20,4) NOT NULL,
  uncosted_units BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (month_start, line_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales_fact_months (
  month_start DATE NOT NULL,
  computed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (month_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The staff report's measures per day and order shape: staff member, payment method, order type,
-- order status and voiding user (the report's filters and groupings). The order measures are the
-- live query's own expressions, evaluated per shape when the day is computed; the line measures
-- cover paid, not voided orders, as in the live query. Reading is plain sums.
CREATE TABLE IF NOT EXISTS sales_day_staff_facts (
  business_date DATE NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  staff_id BIGINT UNSIGNED NULL,
  payment_method VARCHAR(20) NULL,
  order_type VARCHAR(20) NOT NULL,
  order_status VARCHAR(20) NOT NULL,
  voided_by BIGINT UNSIGNED NULL,
  total_orders INT UNSIGNED NOT NULL,
  orders_count INT UNSIGNED NOT NULL,
  voided_orders_count INT UNSIGNED NOT NULL,
  gross_sales DECIMAL(20,4) NOT NULL,
  cash_sales DECIMAL(20,4) NOT NULL,
  gcash_sales DECIMAL(20,4) NOT NULL,
  card_sales DECIMAL(20,4) NOT NULL,
  unconfirmed_orders_count INT UNSIGNED NOT NULL,
  unconfirmed_sales DECIMAL(20,4) NOT NULL,
  unconfirmed_cash_sales DECIMAL(20,4) NOT NULL,
  confirmed_orders_count INT UNSIGNED NOT NULL,
  confirmed_sales DECIMAL(20,4) NOT NULL,
  confirmed_cash_sales DECIMAL(20,4) NOT NULL,
  last_owner_confirmed_at DATETIME NULL,
  units_sold BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cogs DECIMAL(20,4) NOT NULL DEFAULT 0,
  uncosted_units BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (business_date, line_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Closed months of staff facts (same shape, same measures), rolled up with the product rollup and
-- deleted with it when one of the month's days changes.
CREATE TABLE IF NOT EXISTS sales_month_staff_facts (
  month_start DATE NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  staff_id BIGINT UNSIGNED NULL,
  payment_method VARCHAR(20) NULL,
  order_type VARCHAR(20) NOT NULL,
  order_status VARCHAR(20) NOT NULL,
  voided_by BIGINT UNSIGNED NULL,
  total_orders INT UNSIGNED NOT NULL,
  orders_count INT UNSIGNED NOT NULL,
  voided_orders_count INT UNSIGNED NOT NULL,
  gross_sales DECIMAL(20,4) NOT NULL,
  cash_sales DECIMAL(20,4) NOT NULL,
  gcash_sales DECIMAL(20,4) NOT NULL,
  card_sales DECIMAL(20,4) NOT NULL,
  unconfirmed_orders_count INT UNSIGNED NOT NULL,
  unconfirmed_sales DECIMAL(20,4) NOT NULL,
  unconfirmed_cash_sales DECIMAL(20,4) NOT NULL,
  confirmed_orders_count INT UNSIGNED NOT NULL,
  confirmed_sales DECIMAL(20,4) NOT NULL,
  confirmed_cash_sales DECIMAL(20,4) NOT NULL,
  last_owner_confirmed_at DATETIME NULL,
  units_sold BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cogs DECIMAL(20,4) NOT NULL DEFAULT 0,
  uncosted_units BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (month_start, line_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Stock movements per Manila day and user, for the staff report's "inventory actions". Checkout
-- writes one movement per ingredient, so this table grows with every sale. Built like 057's ledger
-- cache: the API folds movements older than a minute in id order (api/src/utils/movementCounts.js),
-- and readers add the movements past the fold point. Movements are only ever appended (a reversal
-- updates reversed_by_movement_id, which is not counted). The trigger keeps the counts exact if a
-- folded movement is deleted by hand (the test suite cleans up this way); after a TRUNCATE, empty
-- inventory_movement_day_counts and set folded_through_id back to 0.
-- user_key is the movement's user_id, or 0 for none (the report never shows those). Deleting a
-- user nulls its movements' user_id through the foreign key, which fires no trigger; the count
-- keeps the old id, which the report never shows either (it lists existing users only).
CREATE TABLE IF NOT EXISTS inventory_movement_day_counts (
  business_date DATE NOT NULL,
  user_key BIGINT UNSIGNED NOT NULL,
  movement_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY (business_date, user_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS inventory_movement_counts_state (
  id TINYINT UNSIGNED NOT NULL,
  folded_through_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO inventory_movement_counts_state (id, folded_through_id) VALUES (1, 0);

-- DATE() follows the deleting session's time zone: the API's sessions use +08:00 (Manila).
DROP TRIGGER IF EXISTS trg_inventory_movements_count_delete;
CREATE TRIGGER trg_inventory_movements_count_delete AFTER DELETE ON inventory_movements FOR EACH ROW
  UPDATE inventory_movement_day_counts
     SET movement_count = movement_count - 1
   WHERE business_date = DATE(OLD.created_at)
     AND user_key = COALESCE(OLD.user_id, 0)
     AND OLD.id <= (SELECT folded_through_id FROM inventory_movement_counts_state WHERE id = 1);

-- One row: every order_status_events row with id <= through_event_id has been applied.
CREATE TABLE IF NOT EXISTS sales_facts_state (
  id TINYINT UNSIGNED NOT NULL,
  through_event_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO sales_facts_state (id, through_event_id) VALUES (1, 0);
