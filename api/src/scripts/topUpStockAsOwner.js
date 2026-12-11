/**
 * One-off: top up every active ingredient to at least 5x what is on hand (never below its maximum
 * stock) and book the extra stock as supplied by the owner (Dr 1050 / Cr 3010). It does not touch
 * profit, and the stock books keep matching the Inventory page.
 *
 *   node src/scripts/topUpStockAsOwner.js            dry run (rolled back)
 *   node src/scripts/topUpStockAsOwner.js --apply    write
 */
import "dotenv/config";
import pool from "../database.js";
import { postBalancedEntry, round2 } from "../utils/ledgerService.js";

const FACTOR = 5;
const KEY = "topup:2026-12-06:owner_stock_x5";
const applyMode = process.argv.includes("--apply");

const connection = await pool.getConnection();
try {
  const [[admin]] = await connection.query("SELECT id, display_name FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
  if (!admin) throw new Error("No admin user found.");
  const [[done]] = await connection.query("SELECT id FROM journal_entries WHERE idempotency_key = ? LIMIT 1", [KEY]);
  if (done) {
    console.log(JSON.stringify({ mode: "skipped", reason: `Already applied (entry ${done.id}).` }));
  } else {
    await connection.beginTransaction();
    try {
      const [items] = await connection.query(
        "SELECT id, name, unit, quantity, maximum_stock, unit_cost FROM inventory_items WHERE is_archived = FALSE ORDER BY id FOR UPDATE",
      );
      const rows = [];
      let totalValue = 0;
      for (const item of items) {
        const qty = Number(item.quantity);
        const max = item.maximum_stock == null ? 0 : Number(item.maximum_stock);
        const target = Math.round(Math.max(qty * FACTOR, max) * 1e6) / 1e6;
        const change = Math.round((target - qty) * 1e6) / 1e6;
        if (change <= 0) continue;
        const value = round2(change * Number(item.unit_cost));
        totalValue += value;
        const newMax = item.maximum_stock == null ? target : Math.max(max, target);
        await connection.query("UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?", [target, newMax, item.id]);
        await connection.query(
          `INSERT INTO inventory_movements (
             inventory_item_id, user_id, movement_type, quantity_change, note,
             item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit,
             unit_cost_before, unit_cost_after
           ) VALUES (?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [item.id, admin.id, change, "Stock added by owner (top-up to 5x)", item.name, admin.display_name || "Admin", qty, target, item.unit, item.unit_cost, item.unit_cost],
        );
        rows.push({ name: item.name, from: qty, to: target, unit: item.unit, value });
      }
      totalValue = round2(totalValue);
      if (totalValue >= 0.01) {
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock added by owner: top-up of ${rows.length} ingredients (₱${totalValue.toFixed(2)})`,
          idempotencyKey: KEY,
          createdBy: Number(admin.id),
          lines: [
            { accountCode: "1050", debit: totalValue, credit: 0, lineMemo: "Stock supplied by owner" },
            { accountCode: "3010", debit: 0, credit: totalValue, lineMemo: "Owner's capital" },
          ],
        });
      }
      const [[led]] = await connection.query(
        `SELECT COALESCE(SUM(jel.debit - jel.credit),0) bal FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id=jel.account_id WHERE coa.account_code='1050'`,
      );
      const [[live]] = await connection.query("SELECT COALESCE(SUM(quantity*unit_cost),0) val FROM inventory_items WHERE is_archived = FALSE");
      console.log(JSON.stringify({
        mode: applyMode ? "applied" : "dry-run (rolled back)",
        items: rows.length, addedValue: totalValue, ledger1050: round2(led.bal), liveStockValue: round2(live.val),
        booksMatch: Math.abs(round2(led.bal) - round2(live.val)) < 0.01,
        sample: rows.slice(0, 8),
      }, null, 2));
      if (applyMode) await connection.commit(); else await connection.rollback();
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  }
} finally {
  connection.release();
  await pool.end();
}
