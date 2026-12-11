/**
 * One-off: restock every active ingredient to FACTOR x its maximum stock (never lowering anything)
 * and raise the maximum to match. The extra stock is booked as supplied by the owner
 * (Dr 1050 / Cr 3010), so profit is untouched and the stock books keep matching the Inventory page.
 *
 *   node src/scripts/restockToMultipleOfMax.js                    local database, dry run (rolled back)
 *   node src/scripts/restockToMultipleOfMax.js --apply            local database, write
 *   node src/scripts/restockToMultipleOfMax.js --remote           Railway, dry run (asks host/user/password, hidden)
 *   node src/scripts/restockToMultipleOfMax.js --remote --apply   Railway, write
 *
 * It runs once per database: the journal entry's idempotency key stops a second run.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const FACTOR = 3;
const KEY = "topup:2026-12-11:owner_stock_3x_max";
const applyMode = process.argv.includes("--apply");
const remoteMode = process.argv.includes("--remote");

function ask(label, { hidden = false, fallback = "" } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (t) => { if (t.includes(label)) rl.output.write(t); };
    rl.question(`${label}${fallback ? ` [${fallback}]` : ""}: `, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim() || fallback);
    });
  });
}

if (remoteMode) {
  process.env.DB_HOST = await ask("Host", { fallback: "tramway.proxy.rlwy.net" });
  process.env.DB_PORT = await ask("Port", { fallback: "32235" });
  process.env.DB_USER = await ask("User", { fallback: "root" });
  process.env.DB_NAME = await ask("Database", { fallback: "amaya" });
  process.env.DB_PASSWORD = await ask("Password (hidden)", { hidden: true });
}

// Loaded after the prompts so the pool picks up the remote settings.
const { default: pool } = await import("../database.js");
const { postBalancedEntry, round2 } = await import("../utils/ledgerService.js");

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name, @@hostname AS host");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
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
      if (applyMode) {
        // Railway has no automatic backups, so keep the stock table as it was before this run.
        const dir = path.resolve(process.cwd(), "..", "database", "backups");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `inventory_items_before_restock_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify(items, null, 2));
        console.log(`Saved the stock table before the change: ${file}`);
      }
      const rows = [];
      let totalValue = 0;
      for (const item of items) {
        const qty = Number(item.quantity);
        const max = item.maximum_stock == null ? 0 : Number(item.maximum_stock);
        // No maximum set: fall back to what is on hand, so the item still gets a sensible target.
        const base = max > 0 ? max : qty;
        const target = Math.round(Math.max(qty, base * FACTOR) * 1e6) / 1e6;
        const change = Math.round((target - qty) * 1e6) / 1e6;
        if (change <= 0) continue;
        const value = round2(change * Number(item.unit_cost));
        totalValue += value;
        const newMax = Math.max(max, target);
        await connection.query("UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?", [target, newMax, item.id]);
        await connection.query(
          `INSERT INTO inventory_movements (
             inventory_item_id, user_id, movement_type, quantity_change, note,
             item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit,
             unit_cost_before, unit_cost_after
           ) VALUES (?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [item.id, admin.id, change, `Stock added by owner (restock to ${FACTOR}x maximum)`, item.name, admin.display_name || "Admin", qty, target, item.unit, item.unit_cost, item.unit_cost],
        );
        rows.push({ name: item.name, from: qty, to: target, unit: item.unit, value });
      }
      totalValue = round2(totalValue);
      if (totalValue >= 0.01) {
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock added by owner: restock of ${rows.length} ingredients to ${FACTOR}x maximum (₱${totalValue.toFixed(2)})`,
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
        sample: rows.slice(0, 10),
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
