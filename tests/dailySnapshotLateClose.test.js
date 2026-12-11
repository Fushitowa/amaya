import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { postBalancedEntry } from "../api/src/utils/ledgerService.js";
import { getAssetTotalsAsOf } from "../api/src/services/financesReportService.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// A shift closed on a later day than it opened must record that day's own closing value. It used to
// read today's live balances, so a stock top-up posted days later showed up as that day's "change".
const DAY = "2001-06-06";
const NEXT_DAY = "2001-06-07";

describe("Daily cash & stock check: a shift closed on a later day", () => {
  const tracker = createCleanupTracker();
  let server;
  let admin;
  let sessionId;
  const entryIds = [];

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin", username: makeUniqueTag("late_close").toLowerCase() });
    await pool.query("DELETE FROM store_daily_asset_snapshots WHERE business_date = ?", [DAY]);
  });

  after(async () => {
    try {
      await pool.query("DELETE FROM store_daily_asset_snapshots WHERE business_date = ?", [DAY]);
      if (sessionId) await pool.query("DELETE FROM cashier_sessions WHERE id = ?", [sessionId]);
      if (entryIds.length) {
        const marks = entryIds.map(() => "?").join(",");
        await pool.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${marks})`, entryIds);
        await pool.query(`DELETE FROM journal_entries WHERE id IN (${marks})`, entryIds);
      }
      await tracker.cleanup();
      await server.close();
    } finally {
      await pool.end();
    }
  });

  const postStock = async (amount, date, key) => {
    const res = await postBalancedEntry(pool, {
      entryType: "adjustment",
      memo: `Late close test stock ${key}`,
      idempotencyKey: `${makeUniqueTag("late_close")}:${key}`,
      entryDate: `${date} 10:00:00`,
      createdBy: admin.id,
      lines: [
        { accountCode: "1050", debit: amount, credit: 0 },
        { accountCode: "3010", debit: 0, credit: amount },
      ],
    });
    entryIds.push(res.entryId);
  };

  it("uses the books at the end of the shift's own day, not today's balances", async () => {
    await postStock(40, DAY, "same-day");
    await postStock(5000, NEXT_DAY, "later");

    await pool.query(
      `INSERT INTO store_daily_asset_snapshots
         (business_date, status, opening_liquid_assets, opening_inventory_value, opening_non_current_assets, opening_total_assets, opened_by)
       VALUES (?, 'open', 0, 0, 0, 0, ?)`,
      [DAY, admin.id],
    );
    const [res] = await pool.execute(
      `INSERT INTO cashier_sessions (user_id, cashier_name_snapshot, opened_at, status, opening_float)
       VALUES (?, 'Late Close', ?, 'open', 0)`,
      [admin.id, `${DAY} 13:00:00`],
    );
    sessionId = Number(res.insertId);

    const closeRes = await server.requestJson(`/api/sessions/${sessionId}/close`, {
      method: "POST",
      token: admin.token,
      body: { countedCash: 0 },
    });
    assert.equal(closeRes.status, 200, closeRes.text);

    const [[snap]] = await pool.query(
      "SELECT closing_inventory_value, closing_total_assets, net_asset_delta FROM store_daily_asset_snapshots WHERE business_date = ?",
      [DAY],
    );
    const endOfDay = await getAssetTotalsAsOf(pool, `${NEXT_DAY} 00:00:00`);
    const endOfNextDay = await getAssetTotalsAsOf(pool, "2001-06-08 00:00:00");

    assert.equal(Number(snap.closing_inventory_value), endOfDay.inventory, "closing stock is the books at the end of that day");
    assert.equal(Number(snap.closing_total_assets), endOfDay.total);
    assert.equal(Number(snap.net_asset_delta), endOfDay.total, "opening was 0, so the change is that day's closing value");
    assert.equal(
      Math.round((endOfNextDay.inventory - endOfDay.inventory) * 100) / 100,
      5000,
      "the later ₱5,000 top-up is left out of that day's closing",
    );
  });
});
