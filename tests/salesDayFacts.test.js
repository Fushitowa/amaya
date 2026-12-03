import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pool from "../api/src/database.js";
import { loadOrderSummary } from "../api/src/services/ordersQueryService.js";
import { queryProductReportData, resolveRange } from "../api/src/services/reportsQueryService.js";
import { permanentlyDeleteMenuProduct } from "../api/src/routes/archive.js";
import { queryStaffPerformanceData } from "../api/src/routes/reports.js";
import { NOT_CANCELLED_ORDER_STATUSES } from "../api/src/services/salesSql.js";
import { countMovementsByUser, refreshMovementCounts } from "../api/src/utils/movementCounts.js";
import {
  describeSalesFactPlan,
  factRangeSql,
  liveRangeSql,
  monthStartOf,
  planSalesFactRanges,
  readWithSalesFacts,
  refreshSalesDayFacts,
  resetSalesFacts,
  salesFactStats,
} from "../api/src/services/salesFactsService.js";
import { getManilaTodayDateStr } from "../shared/manilaDate.js";
import { addDaysIsoDate } from "../shared/restockSuggestion.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// Migration 058: closed days are read from daily facts (and whole months from a monthly rollup),
// everything else live. Whatever has or has not been computed yet, every report must equal the
// live-only query exactly.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("planSalesFactRanges: which days come from facts", () => {
  const march = (day) => `2026-03-${String(day).padStart(2, "0")}`;
  const days = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => march(first + i));

  it("reads clean closed days from facts and everything else live, never today", () => {
    const plan = planSalesFactRanges({ today: march(10), coveredDays: days(5, 10), dirtyDays: [march(7)] });
    assert.deepEqual(plan.factRanges, [[march(5), march(6)], [march(8), march(9)]]);
    assert.deepEqual(plan.liveRanges, [[null, march(5)], [march(7), march(8)], [march(10), null]]);
  });

  it("clips to the requested range and keeps today live when the range reaches it", () => {
    const inside = planSalesFactRanges({ from: march(6), to: march(8), today: march(10), coveredDays: days(5, 9) });
    assert.deepEqual(inside.factRanges, [[march(6), march(8)]]);
    assert.deepEqual(inside.liveRanges, []);
    const reachingToday = planSalesFactRanges({ from: march(8), to: march(10), today: march(10), coveredDays: days(5, 10) });
    assert.deepEqual(reachingToday.factRanges, [[march(8), march(9)]]);
    assert.deepEqual(reachingToday.liveRanges, [[march(10), march(11)]]);
    assert.equal(planSalesFactRanges({ from: march(10), to: march(10), today: march(10), coveredDays: days(5, 10) }), null);
  });

  it("a day becomes readable from facts only after Manila midnight has closed it", () => {
    const beforeMidnight = planSalesFactRanges({ today: march(10), coveredDays: [march(10)] });
    assert.equal(beforeMidnight, null);
    const afterMidnight = planSalesFactRanges({ today: march(11), coveredDays: [march(10)] });
    assert.deepEqual(afterMidnight.factRanges, [[march(10), march(10)]]);
    assert.deepEqual(afterMidnight.liveRanges, [[null, march(10)], [march(11), null]]);
  });

  it("uses a month's rollup only when the whole month is inside the range and clean", () => {
    const february = Array.from({ length: 28 }, (_, i) => `2026-02-${String(i + 1).padStart(2, "0")}`);
    const covered = [...february, ...days(1, 9)];
    const clean = planSalesFactRanges({ today: march(10), coveredDays: covered, coveredMonths: ["2026-02-01"] });
    assert.deepEqual(clean.factRanges, [["2026-02-01", march(9)]]);
    assert.deepEqual(clean.monthRanges, [["2026-02-01", "2026-02-01"]]);
    assert.deepEqual(clean.leftoverRanges, [[march(1), march(9)]]);

    const dirtyDay = planSalesFactRanges({ today: march(10), coveredDays: covered, coveredMonths: ["2026-02-01"], dirtyDays: ["2026-02-14"] });
    assert.deepEqual(dirtyDay.monthRanges, []);
    assert.deepEqual(dirtyDay.leftoverRanges, [["2026-02-01", "2026-02-13"], ["2026-02-15", march(9)]]);

    const partial = planSalesFactRanges({ from: "2026-02-02", today: march(10), coveredDays: covered, coveredMonths: ["2026-02-01"] });
    assert.deepEqual(partial.monthRanges, []);
  });

  it("falls back to live when the fact days are too fragmented", () => {
    const plan = planSalesFactRanges({ today: march(10), coveredDays: [march(1), march(3), march(5)], maxRanges: 2 });
    assert.equal(plan, null);
  });

  it("builds half-open live conditions and inclusive fact conditions", () => {
    assert.deepEqual(liveRangeSql([[null, march(5)], [march(7), march(8)], [march(10), null]], "o.created_at"), {
      sql: "(o.created_at < ? OR (o.created_at >= ? AND o.created_at < ?) OR o.created_at >= ?)",
      params: [`${march(5)} 00:00:00`, `${march(7)} 00:00:00`, `${march(8)} 00:00:00`, `${march(10)} 00:00:00`],
    });
    assert.deepEqual(liveRangeSql([], "o.created_at"), { sql: "0 = 1", params: [] });
    assert.deepEqual(factRangeSql([[march(1), march(2)]], "f.business_date"), {
      sql: "(f.business_date BETWEEN ? AND ?)",
      params: [march(1), march(2)],
    });
    assert.deepEqual(factRangeSql([], "f.business_date"), { sql: "0 = 1", params: [] });
  });
});

describe("Daily sales facts (migration 058) answer exactly like the live reports", () => {
  let server;
  const tracker = createCleanupTracker();
  const today = getManilaTodayDateStr();
  const recentDay = addDaysIsoDate(today, -3);
  const oldDay = addDaysIsoDate(today, -40); // its month has always closed
  const state = {};

  const refresh = async () => {
    const movements = await refreshMovementCounts({ marginSeconds: 0 });
    assert.equal(movements.skipped, undefined, JSON.stringify(movements));
    return refreshSalesDayFacts({ marginSeconds: 0, budgetMs: 120_000, maxDays: 100_000 });
  };
  const staffQueries = () => [
    { rangeKey: "all" },
    { rangeKey: "30d" },
    { rangeKey: "today" },
    { rangeKey: "custom", from: oldDay, to: recentDay },
    { rangeKey: "all", paymentMethod: "Cash" },
    { rangeKey: "all", orderType: "Takeout" },
    { rangeKey: "all", status: "Cancelled" },
    { rangeKey: "all", status: "Preparing" },
    { rangeKey: "all", role: "staff", sortBy: "unitsSold" },
  ];
  // inspectedBefore is the database clock at the time of the read.
  const withoutClock = (report) => JSON.parse(JSON.stringify(report, (key, value) => (key === "inspectedBefore" ? undefined : value)));
  const movementRanges = () => [
    {},
    { start: `${oldDay} 00:00:00`, end: `${today} 23:59:59` },
    { start: `${today} 00:00:00`, end: `${today} 23:59:59` },
  ];
  // Per existing user, as the staff report uses them. (Deleting a user nulls its movements' user_id
  // through the foreign key, which fires no trigger: the folded count keeps the old id, which the
  // report never shows.)
  const byUser = async (rows) => {
    const [users] = await pool.execute("SELECT id FROM users");
    const known = new Set(users.map((user) => Number(user.id)));
    return Object.fromEntries(rows
      .filter((row) => row.user_id != null && known.has(Number(row.user_id)))
      .map((row) => [String(row.user_id), Number(row.inventory_actions_count)]));
  };
  const productQueries = () => [
    { rangeKey: "all" },
    { rangeKey: "30d" },
    { rangeKey: "7d" },
    { rangeKey: "today" },
    { rangeKey: "custom", from: oldDay, to: recentDay },
    { rangeKey: "all", orderType: "Dine-in" },
    { rangeKey: "all", paymentMethod: "Cash", staffId: String(state.staff.id) },
    { rangeKey: "all", category: state.drinkCategory },
    { rangeKey: "all", sortBy: "productName", sortDir: "asc" },
    { rangeKey: "all", sortBy: "marginPercent" },
    { rangeKey: "all", page: "2", limit: "1" },
  ];

  // Every report through the facts path must deep-equal its live-only twin. Returns how many of
  // those reads actually used facts.
  async function assertFactsMatchLive(label) {
    const factReadsBefore = salesFactStats.factReads;
    assert.deepEqual(await loadOrderSummary(), await loadOrderSummary({ useFacts: false }), `${label}: summary tiles`);
    for (const query of productQueries()) {
      const range = resolveRange(query);
      assert.deepEqual(
        await queryProductReportData(range, query, { paginate: true }),
        await queryProductReportData(range, query, { paginate: true, useFacts: false }),
        `${label}: products ${JSON.stringify(query)}`,
      );
    }
    for (const query of staffQueries()) {
      const range = resolveRange(query);
      assert.deepEqual(
        withoutClock(await queryStaffPerformanceData(range, query)),
        withoutClock(await queryStaffPerformanceData(range, query, { useFacts: false })),
        `${label}: staff ${JSON.stringify(query)}`,
      );
    }
    for (const range of movementRanges()) {
      assert.deepEqual(
        await byUser(await countMovementsByUser(range)),
        await byUser(await countMovementsByUser(range, { useCounts: false })),
        `${label}: stock movements ${JSON.stringify(range)}`,
      );
    }
    return salesFactStats.factReads - factReadsBefore;
  }

  const covers = (ranges, day) => ranges.some(([first, last]) => first <= day && day <= last);

  async function checkout(items, { type = "Counter" } = {}) {
    const res = await server.requestJson("/api/orders", {
      method: "POST",
      token: state.staff.token,
      body: { type, paymentMethod: "Cash", cashTendered: 1000, items },
    });
    assert.equal(res.status, 201, res.text);
    const [[row]] = await pool.execute("SELECT id FROM orders WHERE order_number = ?", [res.data.id]);
    return { number: res.data.id, id: Number(row.id), items: res.data.items };
  }

  async function backdate(order, day) {
    await pool.execute(
      "UPDATE orders SET created_at = TIMESTAMP(?, TIME(created_at)) WHERE id = ?",
      [day, order.id],
    );
  }

  before(async () => {
    server = await startTestServer();
    await resetSalesFacts();
  });

  after(async () => {
    try {
      // Facts first: the cleanup below deletes orders without writing order events.
      await resetSalesFacts();
      await tracker.cleanup();
    } finally {
      if (server) await server.close();
      await pool.end();
    }
  });

  it("computes closed days and months, and every report equals the live query", async () => {
    const tag = makeUniqueTag("Facts");
    state.admin = await tracker.createUser({ role: "admin" });
    state.staff = await tracker.createUser({ role: "staff" });

    const cupRes = await server.requestJson("/api/inventory", {
      method: "POST",
      token: state.admin.token,
      body: { item: `Facts Cup ${tag}`, category: "Cups & Lids", quantity: 200, unit: "pcs", purchasePrice: 400, packageQuantity: 1, contentsPerPackage: 200 },
    });
    assert.equal(cupRes.status, 201, cupRes.text);
    const cupId = Number(cupRes.data.id);
    tracker.inventoryItemIds.add(cupId);

    state.drinkCategory = `Facts_Drink_${tag}`;
    const [drinkCat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'drink')", [state.drinkCategory]);
    tracker.menuCategoryIds.add(Number(drinkCat.insertId));
    const [snackCat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'single_fixed')", [`Facts_Snack_${tag}`]);
    tracker.menuCategoryIds.add(Number(snackCat.insertId));

    const cup = { inventoryItemId: cupId, name: `Facts Cup ${tag}`, quantityUsed: 1, unit: "pcs", stockUnit: "pcs" };
    const drinkRes = await server.requestJson("/api/menu", {
      method: "POST",
      token: state.admin.token,
      body: { name: `Facts Drink ${tag}`, category: state.drinkCategory, price: "120.00", stock: 0, sizes: [{ label: "Regular", price: 120, ingredients: [cup] }], ingredients: [cup] },
    });
    assert.equal(drinkRes.status, 201, drinkRes.text);
    state.drinkId = Number(drinkRes.data.id);
    tracker.productIds.add(state.drinkId);

    state.snackName = `Facts Snack ${tag}`;
    const snackRes = await server.requestJson("/api/menu", {
      method: "POST",
      token: state.admin.token,
      body: { name: state.snackName, category: `Facts_Snack_${tag}`, price: "55.00", costPrice: "20.00", stock: 50, sizes: [{ label: "Regular", price: 55 }], ingredients: [] },
    });
    assert.equal(snackRes.status, 201, snackRes.text);
    state.snackId = Number(snackRes.data.id);
    tracker.productIds.add(state.snackId);

    const drink = (quantity) => ({ productId: state.drinkId, size: "Regular", quantity });
    const snack = (quantity) => ({ productId: state.snackId, size: "Regular", quantity });
    state.toVoid = await checkout([drink(1), snack(1)]);
    state.toAdvance = await checkout([drink(2)], { type: "Dine-in" });
    state.toRevert = await checkout([drink(2), snack(1)], { type: "Takeout" });
    state.oldKept = await checkout([snack(3)]);
    state.todayOrder = await checkout([drink(1)]);
    await backdate(state.toVoid, recentDay);
    await backdate(state.toAdvance, recentDay);
    await backdate(state.toRevert, oldDay);
    await backdate(state.oldKept, oldDay);

    // Nothing computed yet: every read is live, and equal by construction.
    assert.equal(await describeSalesFactPlan(), null);
    assert.equal(await assertFactsMatchLive("before any facts"), 0);

    const first = await refresh();
    assert.equal(first.remainingDays, 0);
    assert.ok(first.backfilledDays >= 40, `backfilled ${first.backfilledDays} day(s)`);
    assert.ok(first.rolledUpMonths >= 1, "the old order's month is rolled up");

    const [[recentTotals]] = await pool.execute(
      "SELECT paid_orders, pending_orders, units_sold FROM sales_day_totals WHERE business_date = ?",
      [recentDay],
    );
    assert.ok(Number(recentTotals.paid_orders) >= 2 && Number(recentTotals.pending_orders) >= 2 && Number(recentTotals.units_sold) >= 4);
    const plan = await describeSalesFactPlan();
    assert.ok(covers(plan.factRanges, recentDay) && covers(plan.factRanges, oldDay));
    assert.ok(covers(plan.monthRanges, monthStartOf(oldDay)), "the all-time product report reads the old month's rollup");
    assert.ok(!covers(plan.factRanges, today), "today is always live");

    assert.ok(await assertFactsMatchLive("after the backfill") >= 1, "the facts path was used");
    const summary = await loadOrderSummary();
    assert.ok(summary.todayPaidOrders >= 1 && summary.allTimePaidOrders >= 5);
  });

  it("a void, a partial revert and a status change read their day live until it is recomputed", async () => {
    const voided = await server.requestJson(`/api/orders/${state.toVoid.number}/void`, {
      method: "POST",
      token: state.admin.token,
      body: { reason: "Sales facts test void", restoreStock: true },
    });
    assert.equal(voided.status, 200, voided.text);
    assert.ok(!covers((await describeSalesFactPlan()).factRanges, recentDay), "the voided order's day is read live");
    await assertFactsMatchLive("after the void, before the refresh");
    const afterVoid = await refresh();
    assert.ok(afterVoid.invalidatedDays >= 1 && afterVoid.backfilledDays >= 1);
    assert.ok(covers((await describeSalesFactPlan()).factRanges, recentDay), "the day is back on facts");
    const [[recentTotals]] = await pool.execute("SELECT voided_orders FROM sales_day_totals WHERE business_date = ?", [recentDay]);
    assert.ok(Number(recentTotals.voided_orders) >= 1);
    await assertFactsMatchLive("after the void, recomputed");

    const drinkLine = state.toRevert.items.find((item) => Number(item.productId) === state.drinkId);
    const reverted = await server.requestJson(`/api/orders/${state.toRevert.number}/items/${drinkLine.id}/revert`, {
      method: "POST",
      token: state.admin.token,
      body: { quantity: 1, reason: "Sales facts test revert", restoreStock: true },
    });
    assert.equal(reverted.status, 200, reverted.text);
    const midPlan = await describeSalesFactPlan();
    assert.ok(!covers(midPlan.factRanges, oldDay) && !covers(midPlan.monthRanges, monthStartOf(oldDay)), "the day and its month are read live");
    await assertFactsMatchLive("after the partial revert, before the refresh");
    const afterRevert = await refresh();
    assert.ok(afterRevert.rolledUpMonths >= 1, "the month is rolled up again");
    assert.ok(covers((await describeSalesFactPlan()).monthRanges, monthStartOf(oldDay)));
    await assertFactsMatchLive("after the partial revert, recomputed");

    const pendingBefore = (await loadOrderSummary()).pendingOrders;
    const advanced = await server.requestJson(`/api/orders/${state.toAdvance.number}/status`, {
      method: "PATCH",
      token: state.staff.token,
      body: { status: "Preparing" },
    });
    assert.equal(advanced.status, 200, advanced.text);
    assert.equal((await loadOrderSummary()).pendingOrders, pendingBefore - 1, "the pending tile moves at once");
    await assertFactsMatchLive("after the status change, before the refresh");
    await refresh();
    assert.equal((await loadOrderSummary()).pendingOrders, pendingBefore - 1);
    await assertFactsMatchLive("after the status change, recomputed");
  });

  it("an owner confirmation reads its days live until they are recomputed", async () => {
    const staffRow = async () => (await queryStaffPerformanceData(resolveRange({ rangeKey: "all" }), { rangeKey: "all" }))
      .staff.find((row) => row.userId === state.staff.id);
    const before = await staffRow();
    assert.ok(before.unconfirmedOrdersCount >= 3, JSON.stringify(before));
    const confirmed = await server.requestJson(`/api/reports/staff/${state.staff.id}/confirm-sales`, {
      method: "POST",
      token: state.admin.token,
      body: { note: "Sales facts test confirmation" },
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    const plan = await describeSalesFactPlan();
    assert.ok(!covers(plan.factRanges, recentDay) && !covers(plan.factRanges, oldDay), "confirmed days are read live");
    const after = await staffRow();
    assert.equal(after.unconfirmedOrdersCount, 0);
    assert.equal(after.confirmedOrdersCount, before.confirmedOrdersCount + before.unconfirmedOrdersCount);
    assert.ok(after.lastOwnerConfirmedAt);
    await assertFactsMatchLive("after the owner confirmation, before the refresh");
    await refresh();
    assert.ok(covers((await describeSalesFactPlan()).factRanges, oldDay));
    assert.deepEqual(withoutClock(await staffRow()), withoutClock(after));
    await assertFactsMatchLive("after the owner confirmation, recomputed");
  });

  it("a purged menu product reads with no product id, like its order lines", async () => {
    await pool.execute("UPDATE menu_products SET is_archived = 1 WHERE id = ?", [state.snackId]);
    await permanentlyDeleteMenuProduct(state.snackId, { actorId: state.admin.id, actorName: state.admin.displayName });
    // No order event is written for a purge, and none is needed.
    await assertFactsMatchLive("after the purge");
    const report = await queryProductReportData(resolveRange({ rangeKey: "all" }), { rangeKey: "all" });
    const snackRows = report.items.filter((item) => item.productName === state.snackName);
    assert.ok(snackRows.length === 1 && snackRows[0].productId === null, JSON.stringify(snackRows));
  });

  it("stock movement counts stay exact after a hand delete, and the fold never waits on a locked row", async () => {
    const order = await checkout([{ productId: state.drinkId, size: "Regular", quantity: 1 }]);
    const [[movement]] = await pool.execute("SELECT id FROM inventory_movements WHERE order_id = ? ORDER BY id LIMIT 1", [order.id]);
    assert.ok(movement, "checkout wrote a stock movement");

    // A movement locked by another transaction: the fold gives up at once instead of waiting.
    const locker = await pool.getConnection();
    try {
      await locker.beginTransaction();
      await locker.execute("SELECT id FROM inventory_movements WHERE id = ? FOR UPDATE", [movement.id]);
      const started = Date.now();
      const busy = await refreshMovementCounts({ marginSeconds: 0 });
      assert.equal(busy.skipped, "busy");
      assert.ok(Date.now() - started < 5_000, `the fold waited ${Date.now() - started} ms`);
      await assertFactsMatchLive("while a movement is locked");
    } finally {
      await locker.rollback();
      locker.release();
    }
    const folded = await refreshMovementCounts({ marginSeconds: 0 });
    assert.ok(folded.folded >= 1 && folded.foldedThrough >= movement.id, JSON.stringify(folded));

    // Deleting a folded movement by hand (as test cleanup does) keeps the counts exact.
    await pool.execute("DELETE FROM inventory_movements WHERE id = ?", [movement.id]);
    await assertFactsMatchLive("after deleting a folded movement");
  });

  it("SALES_FACTS=off reads every report live", async () => {
    const previous = process.env.SALES_FACTS;
    process.env.SALES_FACTS = "off";
    try {
      const { factReads, liveReads } = salesFactStats;
      await loadOrderSummary();
      await queryProductReportData(resolveRange({ rangeKey: "all" }), { rangeKey: "all" });
      await queryStaffPerformanceData(resolveRange({ rangeKey: "all" }), { rangeKey: "all" });
      assert.equal(salesFactStats.factReads, factReads);
      assert.equal(salesFactStats.liveReads, liveReads + 3);
      assert.deepEqual(await refreshSalesDayFacts(), { skipped: "disabled" });
      assert.equal((await refreshMovementCounts()).skipped, "disabled");
    } finally {
      if (previous === undefined) delete process.env.SALES_FACTS;
      else process.env.SALES_FACTS = previous;
    }
  });

  it("every write to the order tables sits in a file that also writes order_status_events", async () => {
    // The facts notice changed days only through order events. A new write path must write one in
    // the same transaction; then add it here.
    const expected = {
      "routes/orders.js": 7,
      "routes/reports.js": 1,
      "services/ordersReversalService.js": 8,
      // recordOrderPayment (manual payment and GCash QR settlement) moved here from routes/orders.js.
      "services/paymentSettlementService.js": 1,
    };
    const writeRe = /\b(?:INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+`?(?:orders|order_items|order_item_addons|order_inventory_consumptions)`?(?![\w])/gi;
    const srcDir = path.join(ROOT, "api/src");
    const found = {};
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".js")) {
          const text = await readFile(full, "utf8");
          const relative = path.relative(srcDir, full).split(path.sep).join("/");
          const writes = text.match(writeRe)?.length || 0;
          if (writes) {
            found[relative] = writes;
            assert.match(text, /INSERT INTO order_status_events/, `${relative} writes order tables but no order_status_events`);
          }
          // account-manager.js deleteCashier hard-deletes only a cashier that has no records at all
          // (it refuses with 409 when any table points at the user), so no fact can lose its staff id.
          if (relative !== "account-manager.js") {
            assert.doesNotMatch(text, /DELETE\s+FROM\s+`?users\b/i, `${relative} hard-deletes users (the facts keep staff ids)`);
          }
          // The movement counts assume movements are only appended; the one update is not counted.
          assert.doesNotMatch(text, /DELETE\s+FROM\s+`?inventory_movements\b/i, `${relative} deletes stock movements`);
          for (const [, setList] of text.matchAll(/UPDATE\s+`?inventory_movements`?\s+SET\s+([\s\S]*?)\s+WHERE/gi)) {
            const columns = setList.split(",").map((part) => part.split("=")[0].trim());
            assert.deepEqual(columns, ["reversed_by_movement_id"], `${relative} updates stock movement columns ${columns}`);
          }
        }
      }
    };
    await walk(srcDir);
    assert.deepEqual(found, expected);
  });

  it("the unconfirmed-orders status list is every order status except Cancelled", async () => {
    const [[column]] = await pool.execute(
      "SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'order_status'",
    );
    const values = [...String(column.type).matchAll(/'([^']*)'/g)].map((match) => match[1]);
    assert.deepEqual(NOT_CANCELLED_ORDER_STATUSES, values.filter((value) => value !== "Cancelled"));
  });

  // Last: the missing-table fallback pauses facts reads in this process for a minute.
  it("falls back to the live query when the facts tables do not exist yet", async () => {
    const missing = Object.assign(new Error("Table 'sales_day_totals' doesn't exist"), { errno: 1146 });
    const fakeDb = {
      getConnection: async () => ({
        query: async (sql) => {
          if (/^(START TRANSACTION|ROLLBACK|COMMIT)/.test(sql)) return [[]];
          throw missing;
        },
        release() {},
      }),
    };
    const result = await readWithSalesFacts({}, async () => "facts", { db: fakeDb });
    assert.equal(result, null);
    assert.deepEqual(await refreshSalesDayFacts({ db: fakeDb }), { skipped: "not-migrated" });
  });
});
