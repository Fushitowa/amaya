import pool from "../database.js";
import { getManilaTodayDateStr } from "../../../shared/manilaDate.js";
import { addDaysIsoDate } from "../../../shared/restockSuggestion.js";
import {
  DAY_ORDER_TOTALS_SQL,
  PRODUCT_SALE_CONDITIONS,
  LIVE_STAFF_ORDER_COLUMNS,
  STAFF_LINE_MEASURE_NAMES,
  STAFF_ORDER_MEASURE_NAMES,
  STAFF_ORDER_SHAPE,
  productGroupedSql,
  staffLinesSql,
  staffOrderMeasuresSql,
} from "./salesSql.js";

// Daily sales facts (migration 058): one set of totals per closed Manila business day, so all-time
// sales figures read about one row per day instead of every order line, consumption and add-on.
//
// Writing (refreshSalesDayFacts, from the API's once-a-minute background monitor):
// 1. Fold: read the order_status_events past the watermark and delete the facts of the days those
//    orders belong to. Every code path that changes an order writes such an event in the same
//    transaction, so a changed day always loses its facts. Same safety rules as the ledger cache
//    (utils/ledgerBalanceCache.js): only events older than the margin move the watermark, and a
//    locking read waits for any transaction still writing events in the range.
// 2. Backfill: compute every closed day (before today) that has no sales_day_totals row, newest
//    first, one short transaction per day, within a time budget.
// 3. Roll up each closed month whose days all have facts into sales_month_product_facts (one row
//    per product line), for the product report when no staff/payment/order-type filter is set.
//    Step 1 deletes a month's rollup together with any of its days.
// Order write paths never touch these tables, so a checkout can never wait or deadlock on them.
//
// Reading (readWithSalesFacts): inside one consistent snapshot, take the closed days that have
// facts and no event past the watermark, and read every other day (today, changed days, days not
// computed yet) from the live tables. Each day comes from exactly one source, so sums stay exact.
export const SALES_FACTS_MARGIN_SECONDS = 60;
const FOLD_CHUNK_EVENT_IDS = 20_000;
const MAX_FOLD_CHUNKS_PER_REFRESH = 50;
const BACKFILL_BUDGET_MS = 3_000;
const MAX_BACKFILL_DAYS_PER_REFRESH = 120;
const INSERT_BATCH_ROWS = 500;
// Past this many separate fact ranges (a very fragmented history), reading live is simpler.
export const MAX_FACT_RANGES = 64;
const MISSING_TABLE_RETRY_MS = 60_000;
const ER_NO_SUCH_TABLE = 1146;

/** Counters for tests and diagnostics: how reads were answered. */
export const salesFactStats = { factReads: 0, liveReads: 0 };

let factsMissingUntil = 0;
let refreshing = false;

/** SALES_FACTS=off in the API environment turns the facts off (every report reads live). */
export function salesFactsEnabled() {
  return String(process.env.SALES_FACTS || "").trim().toLowerCase() !== "off";
}

export const monthStartOf = (day) => `${day.slice(0, 7)}-01`;

export function nextMonthStart(monthStart) {
  const [year, month] = monthStart.split("-").map(Number);
  const next = new Date(Date.UTC(year, month, 1));
  return `${String(next.getUTCFullYear()).padStart(4, "0")}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export const monthEndOf = (monthStart) => addDaysIsoDate(nextMonthStart(monthStart), -1);

// Sorted YYYY-MM-DD values -> [[first, last], ...] runs, where `next` gives a value's successor.
function mergeRuns(sortedValues, next) {
  const runs = [];
  for (const value of sortedValues) {
    const last = runs[runs.length - 1];
    if (last && next(last[1]) === value) last[1] = value;
    else runs.push([value, value]);
  }
  return runs;
}

/**
 * Split a date span into what is read from facts and what is read live. Pure.
 * from/to: YYYY-MM-DD bounds, inclusive; null means unbounded (the "all" range).
 * coveredDays / coveredMonths: days with sales_day_totals rows, months with a rollup.
 * Returns null when no day can come from facts, else
 *   factRanges:    [[firstDay, lastDay], ...]  every day read from facts (inclusive, ascending)
 *   monthRanges:   [[firstMonth, lastMonth], ...]  whole months the product report can read from
 *                  the monthly rollup (month starts, inclusive)
 *   leftoverRanges: the fact days outside those months
 *   liveRanges:    [[startDay | null, endDay | null], ...]  everything else, half-open
 *                  [start 00:00, end 00:00); null is unbounded
 * Only days before `today` are ever read from facts, and never a day in dirtyDays.
 */
export function planSalesFactRanges({
  from = null,
  to = null,
  today,
  coveredDays,
  dirtyDays = [],
  coveredMonths = [],
  maxRanges = MAX_FACT_RANGES,
}) {
  const lastClosed = addDaysIsoDate(today, -1);
  const dirty = new Set(dirtyDays);
  const days = [...new Set(coveredDays)]
    .filter((day) => day <= lastClosed && (!from || day >= from) && (!to || day <= to) && !dirty.has(day))
    .sort();
  if (!days.length) return null;

  const factRanges = mergeRuns(days, (day) => addDaysIsoDate(day, 1));
  if (factRanges.length > maxRanges) return null;

  const liveRanges = [];
  let cursor = from; // null: from the beginning of time
  for (const [first, last] of factRanges) {
    if (cursor === null || cursor < first) liveRanges.push([cursor, first]);
    cursor = addDaysIsoDate(last, 1);
  }
  const endExclusive = to ? addDaysIsoDate(to, 1) : null;
  if (endExclusive === null || cursor < endExclusive) liveRanges.push([cursor, endExclusive]);

  // A month comes from its rollup only if it lies inside the span and every one of its days is a
  // fact day here (so not today, not changed since, not outside the requested range).
  const factDays = new Set(days);
  const monthDays = new Set();
  const months = [];
  for (const monthStart of [...new Set(coveredMonths)].sort()) {
    const monthEnd = monthEndOf(monthStart);
    if ((from && monthStart < from) || (to && monthEnd > to)) continue;
    const ownDays = [];
    for (let day = monthStart; day <= monthEnd; day = addDaysIsoDate(day, 1)) ownDays.push(day);
    if (!ownDays.every((day) => factDays.has(day))) continue;
    months.push(monthStart);
    for (const day of ownDays) monthDays.add(day);
  }
  return {
    factRanges,
    monthRanges: mergeRuns(months, nextMonthStart),
    leftoverRanges: mergeRuns(days.filter((day) => !monthDays.has(day)), (day) => addDaysIsoDate(day, 1)),
    liveRanges,
  };
}

/** SQL condition selecting the plan's live time ranges on a TIMESTAMP column. */
export function liveRangeSql(liveRanges, column) {
  if (!liveRanges.length) return { sql: "0 = 1", params: [] };
  const parts = [];
  const params = [];
  for (const [start, end] of liveRanges) {
    if (start && end) {
      parts.push(`(${column} >= ? AND ${column} < ?)`);
      params.push(`${start} 00:00:00`, `${end} 00:00:00`);
    } else if (start) {
      parts.push(`${column} >= ?`);
      params.push(`${start} 00:00:00`);
    } else if (end) {
      parts.push(`${column} < ?`);
      params.push(`${end} 00:00:00`);
    } else {
      parts.push("1 = 1");
    }
  }
  return { sql: `(${parts.join(" OR ")})`, params };
}

/** SQL condition selecting inclusive [first, last] ranges on a DATE column. */
export function factRangeSql(factRanges, column) {
  if (!factRanges.length) return { sql: "0 = 1", params: [] };
  return {
    sql: `(${factRanges.map(() => `${column} BETWEEN ? AND ?`).join(" OR ")})`,
    params: factRanges.flat(),
  };
}

/**
 * Run fn(connection, plan) inside one read-only consistent snapshot, with the plan for the
 * from/to span (see planSalesFactRanges). Returns fn's result, or null when the caller should use
 * its live query instead: facts off, no usable facts for the span, or migration 058 not applied.
 */
export async function readWithSalesFacts({ from = null, to = null } = {}, fn, { db = pool } = {}) {
  if (!salesFactsEnabled() || Date.now() < factsMissingUntil) {
    salesFactStats.liveReads += 1;
    return null;
  }
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    // One snapshot for the plan and the data: the background job can't change facts in between.
    await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    txOpen = true;
    const plan = await loadPlan(connection, { from, to });
    const result = plan ? await fn(connection, plan) : null;
    await connection.query("COMMIT");
    txOpen = false;
    salesFactStats[result ? "factReads" : "liveReads"] += 1;
    return result;
  } catch (error) {
    if (txOpen) await connection.query("ROLLBACK").catch(() => {});
    if (Number(error?.errno) === ER_NO_SUCH_TABLE) {
      factsMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
      salesFactStats.liveReads += 1;
      return null;
    }
    throw error;
  } finally {
    connection.release();
  }
}

/** The plan a read of from/to would use right now (null: it would read live). For diagnostics. */
export async function describeSalesFactPlan({ from = null, to = null } = {}, { db = pool } = {}) {
  const connection = await db.getConnection();
  try {
    await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    try {
      return await loadPlan(connection, { from, to });
    } finally {
      await connection.query("COMMIT");
    }
  } finally {
    connection.release();
  }
}

async function loadPlan(connection, { from, to }) {
  const today = getManilaTodayDateStr();
  const lastClosed = addDaysIsoDate(today, -1);
  const factTo = to && to < lastClosed ? to : lastClosed;
  if (from && from > factTo) return null;
  const [covered] = await connection.query(
    `SELECT DATE_FORMAT(business_date, '%Y-%m-%d') AS d
       FROM sales_day_totals
      WHERE business_date BETWEEN ? AND ?`,
    [from || "1000-01-01", factTo],
  );
  if (!covered.length) return null;
  const [months] = await connection.query(
    "SELECT DATE_FORMAT(month_start, '%Y-%m-%d') AS d FROM sales_fact_months WHERE month_start BETWEEN ? AND ?",
    [from ? monthStartOf(from) : "1000-01-01", factTo],
  );
  const [[state]] = await connection.query("SELECT through_event_id FROM sales_facts_state WHERE id = 1");
  if (!state) return null;
  // Days with an event past the watermark changed after their facts were computed: read them live.
  const [dirty] = await connection.query(
    `SELECT DISTINCT DATE_FORMAT(o.created_at, '%Y-%m-%d') AS d
       FROM order_status_events e
       JOIN orders o ON o.id = e.order_id
      WHERE e.id > ?`,
    [state.through_event_id],
  );
  return planSalesFactRanges({
    from,
    to,
    today,
    coveredDays: covered.map((row) => row.d),
    dirtyDays: dirty.map((row) => row.d),
    coveredMonths: months.map((row) => row.d),
  });
}

/**
 * Bring the facts up to date: drop the facts of days whose orders changed (and their months'
 * rollups), compute missing closed days, then roll up closed months whose days are all computed.
 * Returns { invalidatedDays, foldedThrough, backfilledDays, remainingDays, rolledUpMonths }, or
 * { skipped } when the facts are off, a refresh is already running, or 058 is not applied yet.
 */
export async function refreshSalesDayFacts({
  db = pool,
  marginSeconds = SALES_FACTS_MARGIN_SECONDS,
  budgetMs = BACKFILL_BUDGET_MS,
  maxDays = MAX_BACKFILL_DAYS_PER_REFRESH,
} = {}) {
  if (!salesFactsEnabled()) return { skipped: "disabled" };
  if (refreshing) return { skipped: "busy" };
  refreshing = true;
  try {
    const started = Date.now();
    const fold = await foldOrderEvents(db, marginSeconds);
    const backfill = await backfillClosedDays(db, { budgetMs, maxDays, started });
    const rolledUpMonths = backfill.firstDay
      ? await rollupClosedMonths(db, { firstDay: backfill.firstDay, budgetMs, started })
      : 0;
    return {
      invalidatedDays: fold.days,
      foldedThrough: fold.foldedThrough,
      backfilledDays: backfill.computed,
      remainingDays: backfill.remaining,
      rolledUpMonths,
    };
  } catch (error) {
    if (Number(error?.errno) === ER_NO_SUCH_TABLE) return { skipped: "not-migrated" };
    throw error;
  } finally {
    refreshing = false;
  }
}

/** Empty the facts (the next refreshes rebuild them). For hand edits of past orders, and tests. */
export async function resetSalesFacts(db = pool) {
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    await connection.beginTransaction();
    txOpen = true;
    await connection.query("DELETE FROM sales_fact_months");
    await connection.query("DELETE FROM sales_month_product_facts");
    await connection.query("DELETE FROM sales_month_staff_facts");
    await connection.query("DELETE FROM sales_day_totals");
    await connection.query("DELETE FROM sales_day_product_facts");
    await connection.query("DELETE FROM sales_day_staff_facts");
    await connection.commit();
    txOpen = false;
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function foldOrderEvents(db, marginSeconds) {
  const days = new Set();
  let foldedThrough = null;
  for (let chunk = 0; chunk < MAX_FOLD_CHUNKS_PER_REFRESH; chunk += 1) {
    const step = await foldOneChunk(db, marginSeconds);
    foldedThrough = step.foldedThrough;
    for (const day of step.days) days.add(day);
    if (!step.more) break;
  }
  return { days: days.size, foldedThrough };
}

async function foldOneChunk(db, marginSeconds) {
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    // READ COMMITTED: the locking read below locks only existing event rows (no gap locks), so it
    // never blocks a checkout inserting a new event.
    await connection.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await connection.beginTransaction();
    txOpen = true;
    await connection.query("INSERT IGNORE INTO sales_facts_state (id, through_event_id) VALUES (1, 0)");
    const [[state]] = await connection.query("SELECT through_event_id FROM sales_facts_state WHERE id = 1 FOR UPDATE");
    const from = Number(state.through_event_id);

    const [[bound]] = await connection.query(
      "SELECT MAX(id) AS upto FROM order_status_events WHERE id > ? AND created_at <= NOW() - INTERVAL ? SECOND",
      [from, Math.max(0, Number(marginSeconds) || 0)],
    );
    const upto = Number(bound?.upto || 0);
    if (!(upto > from)) {
      await connection.commit();
      txOpen = false;
      return { days: [], foldedThrough: from, more: false };
    }
    const chunkEnd = Math.min(upto, from + FOLD_CHUNK_EVENT_IDS);

    // Wait for any transaction still writing events in the range. Only event rows are locked: a
    // lock on the orders rows could deadlock with a void that holds the order and writes an event.
    await connection.query(
      "SELECT COUNT(*) AS n FROM order_status_events WHERE id > ? AND id <= ? LOCK IN SHARE MODE",
      [from, chunkEnd],
    );
    const [dayRows] = await connection.query(
      `SELECT DISTINCT DATE_FORMAT(o.created_at, '%Y-%m-%d') AS d
         FROM order_status_events e
         JOIN orders o ON o.id = e.order_id
        WHERE e.id > ? AND e.id <= ?`,
      [from, chunkEnd],
    );
    const days = dayRows.map((row) => row.d);
    if (days.length) {
      const months = [...new Set(days.map(monthStartOf))];
      await connection.query("DELETE FROM sales_fact_months WHERE month_start IN (?)", [months]);
      await connection.query("DELETE FROM sales_month_product_facts WHERE month_start IN (?)", [months]);
      await connection.query("DELETE FROM sales_month_staff_facts WHERE month_start IN (?)", [months]);
      await connection.query("DELETE FROM sales_day_totals WHERE business_date IN (?)", [days]);
      await connection.query("DELETE FROM sales_day_product_facts WHERE business_date IN (?)", [days]);
      await connection.query("DELETE FROM sales_day_staff_facts WHERE business_date IN (?)", [days]);
    }
    await connection.query(
      "UPDATE sales_facts_state SET through_event_id = ?, refreshed_at = CURRENT_TIMESTAMP WHERE id = 1",
      [chunkEnd],
    );
    await connection.commit();
    txOpen = false;
    return { days, foldedThrough: chunkEnd, more: chunkEnd < upto };
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function backfillClosedDays(db, { budgetMs, maxDays, started }) {
  const lastClosed = addDaysIsoDate(getManilaTodayDateStr(), -1);
  const [[first]] = await db.query("SELECT DATE_FORMAT(MIN(created_at), '%Y-%m-%d') AS d FROM orders");
  if (!first?.d || first.d > lastClosed) return { computed: 0, remaining: 0, firstDay: null };
  // From the first day of the first order's month, so that month can be rolled up too.
  const firstDay = monthStartOf(first.d);
  const [coveredRows] = await db.query(
    "SELECT DATE_FORMAT(business_date, '%Y-%m-%d') AS d FROM sales_day_totals WHERE business_date BETWEEN ? AND ?",
    [firstDay, lastClosed],
  );
  const covered = new Set(coveredRows.map((row) => row.d));
  const missing = [];
  for (let day = lastClosed; day >= firstDay; day = addDaysIsoDate(day, -1)) {
    if (!covered.has(day)) missing.push(day);
  }

  let computed = 0;
  for (const day of missing) {
    if (computed >= maxDays || Date.now() - started >= budgetMs) break;
    if (await computeDay(db, day)) computed += 1;
  }
  return { computed, remaining: missing.length - computed, firstDay };
}

// One day's staff facts: the live staff report's order measures evaluated per order shape
// (STAFF_ORDER_SHAPE), plus the line measures of the paid, not voided orders of that shape.
// Part of computeDay's transaction.
async function writeStaffFacts(connection, day, bounds) {
  const shapeSelect = STAFF_ORDER_SHAPE.map(([name, expr]) => `${expr} AS ${name}`).join(", ");
  const shapeGroup = STAFF_ORDER_SHAPE.map(([, expr]) => expr).join(", ");
  // dateStrings: the one DATETIME measure is copied as text, never through a JS Date.
  const [orders] = await connection.query({
    sql: `SELECT ${shapeSelect}, ${staffOrderMeasuresSql(LIVE_STAFF_ORDER_COLUMNS)}
            FROM orders o
           WHERE o.created_at BETWEEN ? AND ?
           GROUP BY ${shapeGroup}`,
    values: bounds,
    dateStrings: true,
  });
  const [lines] = await connection.query(staffLinesSql(STAFF_ORDER_SHAPE, ["o.created_at BETWEEN ? AND ?"]), bounds);
  const shapeKey = (row) => JSON.stringify(STAFF_ORDER_SHAPE.map(([name]) => (row[name] == null ? null : String(row[name]))));
  const linesByShape = new Map(lines.map((row) => [shapeKey(row), row]));
  const orderShapes = new Set(orders.map(shapeKey));
  for (const key of linesByShape.keys()) {
    if (!orderShapes.has(key)) throw new Error(`Sales facts: order lines of ${day} have no matching order shape ${key}`);
  }

  const shapeColumns = STAFF_ORDER_SHAPE.map(([name]) => name);
  const columns = ["business_date", "line_no", ...shapeColumns, ...STAFF_ORDER_MEASURE_NAMES, ...STAFF_LINE_MEASURE_NAMES];
  await connection.query("DELETE FROM sales_day_staff_facts WHERE business_date = ?", [day]);
  for (let start = 0; start < orders.length; start += INSERT_BATCH_ROWS) {
    const batch = orders.slice(start, start + INSERT_BATCH_ROWS);
    await connection.query(
      `INSERT INTO sales_day_staff_facts (${columns.join(", ")}) VALUES ?`,
      [batch.map((row, index) => {
        const lineRow = linesByShape.get(shapeKey(row));
        return [
          day,
          start + index + 1,
          ...shapeColumns.map((name) => row[name]),
          ...STAFF_ORDER_MEASURE_NAMES.map((name) => row[name]),
          ...STAFF_LINE_MEASURE_NAMES.map((name) => lineRow?.[name] ?? 0),
        ];
      })],
    );
  }
}

// A closed month's staff facts: the day rows summed per order shape. Part of computeMonth's transaction.
async function rollUpStaffMonth(connection, monthStart, monthEnd) {
  const shape = STAFF_ORDER_SHAPE.map(([name]) => name);
  const measures = [...STAFF_ORDER_MEASURE_NAMES, ...STAFF_LINE_MEASURE_NAMES];
  const aggregate = measures
    .map((name) => (name === "last_owner_confirmed_at" ? `MAX(${name}) AS ${name}` : `SUM(${name}) AS ${name}`))
    .join(", ");
  // GROUP BY with NULL-safe shape values: NULLs group together, as in the live queries.
  const [rows] = await connection.query({
    sql: `SELECT ${shape.join(", ")}, ${aggregate}
            FROM sales_day_staff_facts
           WHERE business_date BETWEEN ? AND ?
           GROUP BY ${shape.join(", ")}`,
    values: [monthStart, monthEnd],
    dateStrings: true,
  });
  await connection.query("DELETE FROM sales_month_staff_facts WHERE month_start = ?", [monthStart]);
  const columns = ["month_start", "line_no", ...shape, ...measures];
  for (let start = 0; start < rows.length; start += INSERT_BATCH_ROWS) {
    const batch = rows.slice(start, start + INSERT_BATCH_ROWS);
    await connection.query(
      `INSERT INTO sales_month_staff_facts (${columns.join(", ")}) VALUES ?`,
      [batch.map((row, index) => [monthStart, start + index + 1, ...shape.map((name) => row[name]), ...measures.map((name) => row[name])])],
    );
  }
}

async function rollupClosedMonths(db, { firstDay, budgetMs, started }) {
  const lastClosed = addDaysIsoDate(getManilaTodayDateStr(), -1);
  const [doneRows] = await db.query("SELECT DATE_FORMAT(month_start, '%Y-%m-%d') AS d FROM sales_fact_months");
  const done = new Set(doneRows.map((row) => row.d));
  let rolled = 0;
  for (let month = monthStartOf(firstDay); monthEndOf(month) <= lastClosed; month = nextMonthStart(month)) {
    if (done.has(month)) continue;
    if (Date.now() - started >= budgetMs) break;
    if (await computeMonth(db, month)) rolled += 1;
  }
  return rolled;
}

/** Roll one closed month up from its day facts. Returns false if not every day has facts yet. */
async function computeMonth(db, monthStart) {
  const monthEnd = monthEndOf(monthStart);
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    await connection.beginTransaction();
    txOpen = true;
    await connection.query("SELECT through_event_id FROM sales_facts_state WHERE id = 1 FOR UPDATE");
    const [[existing]] = await connection.query("SELECT COUNT(*) AS n FROM sales_fact_months WHERE month_start = ?", [monthStart]);
    const [[coverage]] = await connection.query(
      "SELECT COUNT(*) AS n FROM sales_day_totals WHERE business_date BETWEEN ? AND ?",
      [monthStart, monthEnd],
    );
    const daysInMonth = Number(monthEnd.slice(8, 10));
    if (Number(existing.n) > 0 || Number(coverage.n) !== daysInMonth) {
      await connection.commit();
      txOpen = false;
      return false;
    }
    const [rows] = await connection.query(
      `SELECT product_id, product_name_snapshot, size_label, category_name,
              SUM(orders_count) AS orders_count, SUM(units_sold) AS units_sold, SUM(sales) AS sales,
              SUM(addon_sales) AS addon_sales, SUM(cogs) AS cogs, SUM(recipe_cogs) AS recipe_cogs,
              SUM(addon_cogs) AS addon_cogs, SUM(uncosted_units) AS uncosted_units
         FROM sales_day_product_facts
        WHERE business_date BETWEEN ? AND ?
        GROUP BY product_id, product_name_snapshot, size_label, category_name`,
      [monthStart, monthEnd],
    );
    await connection.query("DELETE FROM sales_month_product_facts WHERE month_start = ?", [monthStart]);
    for (let start = 0; start < rows.length; start += INSERT_BATCH_ROWS) {
      const batch = rows.slice(start, start + INSERT_BATCH_ROWS);
      await connection.query(
        `INSERT INTO sales_month_product_facts
           (month_start, line_no, product_id, product_name_snapshot, size_label, category_name,
            orders_count, units_sold, sales, addon_sales, cogs, recipe_cogs, addon_cogs, uncosted_units)
         VALUES ?`,
        [batch.map((row, index) => [
          monthStart, start + index + 1, row.product_id, row.product_name_snapshot, row.size_label, row.category_name,
          row.orders_count, row.units_sold, row.sales, row.addon_sales, row.cogs, row.recipe_cogs,
          row.addon_cogs, row.uncosted_units,
        ])],
      );
    }
    await rollUpStaffMonth(connection, monthStart, monthEnd);
    await connection.query("INSERT INTO sales_fact_months (month_start) VALUES (?)", [monthStart]);
    await connection.commit();
    txOpen = false;
    return true;
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Compute one closed day's facts in one transaction. Returns false if it already had facts. */
async function computeDay(db, day) {
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    await connection.beginTransaction();
    txOpen = true;
    // Serialize with the fold. The day's source rows are read after this lock (REPEATABLE READ
    // takes the snapshot at the first plain read), so a fold that just finished is seen.
    await connection.query("INSERT IGNORE INTO sales_facts_state (id, through_event_id) VALUES (1, 0)");
    await connection.query("SELECT through_event_id FROM sales_facts_state WHERE id = 1 FOR UPDATE");
    const [[existing]] = await connection.query("SELECT COUNT(*) AS n FROM sales_day_totals WHERE business_date = ?", [day]);
    if (Number(existing.n) > 0) {
      await connection.commit();
      txOpen = false;
      return false;
    }

    // Plain (non-locking) reads of the order tables: computing a day never blocks a checkout.
    const bounds = [`${day} 00:00:00`, `${day} 23:59:59`];
    const [products] = await connection.query(
      productGroupedSql(`WHERE ${PRODUCT_SALE_CONDITIONS.join(" AND ")} AND o.created_at BETWEEN ? AND ?`, { grain: true }),
      bounds,
    );
    const [[orders]] = await connection.query(DAY_ORDER_TOTALS_SQL, bounds);

    await connection.query("DELETE FROM sales_day_product_facts WHERE business_date = ?", [day]);
    for (let start = 0; start < products.length; start += INSERT_BATCH_ROWS) {
      const batch = products.slice(start, start + INSERT_BATCH_ROWS);
      // DECIMAL values stay strings end to end, so nothing is rounded through a float.
      await connection.query(
        `INSERT INTO sales_day_product_facts
           (business_date, line_no, product_id, product_name_snapshot, size_label, category_name,
            staff_id, payment_method, order_type, orders_count, units_sold, sales, addon_sales,
            cogs, recipe_cogs, addon_cogs, uncosted_units)
         VALUES ?`,
        [batch.map((row, index) => [
          day, start + index + 1, row.product_id, row.product_name_snapshot, row.size_label, row.category_name,
          row.staff_id, row.payment_method, row.order_type, row.orders_count, row.units_sold, row.sales,
          row.addon_sales, row.cogs, row.recipe_cogs, row.addon_cogs, row.uncosted_units,
        ])],
      );
    }
    await writeStaffFacts(connection, day, bounds);
    // Units and COGS are the sums of the product rows just written: the same lines, so the same totals.
    await connection.query(
      `INSERT INTO sales_day_totals
         (business_date, paid_orders, paid_sales, paid_cash_sales, voided_orders, pending_orders, units_sold, cogs)
       SELECT ?, ?, ?, ?, ?, ?, COALESCE(SUM(units_sold), 0), COALESCE(SUM(cogs), 0)
         FROM sales_day_product_facts
        WHERE business_date = ?`,
      [day, orders.paid_orders, orders.paid_sales, orders.paid_cash_sales, orders.voided_orders, orders.pending_orders, day],
    );
    await connection.commit();
    txOpen = false;
    return true;
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
