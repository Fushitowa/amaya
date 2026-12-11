import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { getDailyReconciliationReport } from "../api/src/services/financesReportService.js";
import { createCleanupTracker, makeUniqueTag } from "./helpers/testServer.js";

// The Daily Cash & Stock Check row keeps a saved copy of the drawer variance taken when a shift closes.
// If a closed shift is corrected afterwards, the report must show the shift's real figure, not the old copy.
const DAY = "2001-05-05";

describe("Daily cash & stock check: drawer variance stays current", () => {
  const tracker = createCleanupTracker();
  let userId;
  const sessionIds = [];

  before(async () => {
    const user = await tracker.createUser({ role: "admin", username: makeUniqueTag("recon_live").toLowerCase() });
    userId = user.id;
    await pool.query("DELETE FROM store_daily_asset_snapshots WHERE business_date = ?", [DAY]);
  });

  after(async () => {
    try {
      await pool.query("DELETE FROM store_daily_asset_snapshots WHERE business_date = ?", [DAY]);
      if (sessionIds.length) {
        await pool.query(`DELETE FROM cashier_sessions WHERE id IN (${sessionIds.map(() => "?").join(",")})`, sessionIds);
      }
      await tracker.cleanup();
    } finally {
      await pool.end();
    }
  });

  const snapshotRow = async () => {
    const report = await getDailyReconciliationReport({ from: DAY, to: DAY });
    return report.items.find((item) => item.businessDate === DAY);
  };

  it("uses the shift's corrected variance instead of the stale saved copy, and the saved copy when no shift closed", async () => {
    await pool.query(
      `INSERT INTO store_daily_asset_snapshots
         (business_date, status, opening_liquid_assets, opening_inventory_value, opening_non_current_assets, opening_total_assets, drawer_variance, opened_by)
       VALUES (?, 'closed', 0, 0, 0, 0, -5934.00, ?)`,
      [DAY, userId],
    );

    assert.equal((await snapshotRow()).drawerVariance, -5934, "no closed shift that day: the saved copy is shown");

    const [res] = await pool.execute(
      `INSERT INTO cashier_sessions (user_id, cashier_name_snapshot, opened_at, closed_at, status, opening_float, expected_cash, counted_cash, variance)
       VALUES (?, 'Recon Live', ?, ?, 'closed', 100, 5935, 5935, 0)`,
      [userId, `${DAY} 13:00:00`, `${DAY} 21:00:00`],
    );
    sessionIds.push(Number(res.insertId));

    assert.equal((await snapshotRow()).drawerVariance, 0, "the corrected shift variance wins over the stale -5934");

    await pool.query("UPDATE cashier_sessions SET variance = -40 WHERE id = ?", [sessionIds[0]]);
    assert.equal((await snapshotRow()).drawerVariance, -40, "a later correction shows up straight away");
  });
});
