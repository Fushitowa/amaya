/**
 * One-off: undo restockToMultipleOfMax.js (the 3x maximum restock of 2026-12-11).
 *
 * For every ingredient the restock changed, it takes back exactly what the restock added
 * (never more than what is on the shelf now, so sales made since then are kept) and puts the
 * maximum back to its original value. The removal is booked as Dr 3010 / Cr 1050, the mirror of
 * the restock entry, so profit is untouched and the stock books keep matching the Inventory page.
 *
 * The "before" numbers come from the JSON the restock saved in database/backups.
 *
 *   node src/scripts/undoRestockToMultipleOfMax.js                    local database, dry run (rolled back)
 *   node src/scripts/undoRestockToMultipleOfMax.js --apply            local database, write
 *   node src/scripts/undoRestockToMultipleOfMax.js --remote           Railway, dry run (asks host/user/password, hidden)
 *   node src/scripts/undoRestockToMultipleOfMax.js --remote --apply   Railway, write
 *   add --file <path> to use a specific backup JSON
 *
 * It runs once per database, and only on a database where the restock was applied.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const FACTOR = 3;
const RESTOCK_KEY = "topup:2026-12-11:owner_stock_3x_max";
const UNDO_KEY = "topup:2026-12-11:undo_owner_stock_3x_max";
const applyMode = process.argv.includes("--apply");
const remoteMode = process.argv.includes("--remote");
const fileArg = process.argv.includes("--file") ? process.argv[process.argv.indexOf("--file") + 1] : null;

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

const backupDir = path.resolve(process.cwd(), "..", "database", "backups");
let backupFile = fileArg ? path.resolve(fileArg) : null;
if (!backupFile) {
  const found = fs.existsSync(backupDir)
    ? fs.readdirSync(backupDir).filter((f) => f.startsWith("inventory_items_before_restock_") && f.endsWith(".json")).sort()
    : [];
  if (!found.length) throw new Error(`No inventory_items_before_restock_*.json found in ${backupDir}. Pass --file <path>.`);
  backupFile = path.join(backupDir, found[found.length - 1]);
}
const before = JSON.parse(fs.readFileSync(backupFile, "utf8"));
console.log(`Using the pre-restock stock table: ${backupFile} (${before.length} items)`);

if (remoteMode) {
  process.env.DB_HOST = await ask("Host", { fallback: "monorail.proxy.rlwy.net" });
  process.env.DB_PORT = await ask("Port", { fallback: "52045" });
  process.env.DB_USER = await ask("User", { fallback: "root" });
  process.env.DB_NAME = await ask("Database", { fallback: "amaya" });
  process.env.DB_PASSWORD = await ask("Password (hidden)", { hidden: true });
}

// Loaded after the prompts so the pool picks up the remote settings.
const { default: pool } = await import("../database.js");
const { postBalancedEntry, round2 } = await import("../utils/ledgerService.js");

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
  const [[admin]] = await connection.query("SELECT id, display_name FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
  if (!admin) throw new Error("No admin user found.");
  const [[restocked]] = await connection.query("SELECT id FROM journal_entries WHERE idempotency_key = ? LIMIT 1", [RESTOCK_KEY]);
  const [[undone]] = await connection.query("SELECT id FROM journal_entries WHERE idempotency_key = ? LIMIT 1", [UNDO_KEY]);
  if (!restocked) {
    console.log(JSON.stringify({ mode: "skipped", reason: "The 3x restock was never applied to this database, so there is nothing to undo." }));
  } else if (undone) {
    console.log(JSON.stringify({ mode: "skipped", reason: `Already undone (entry ${undone.id}).` }));
  } else {
    await connection.beginTransaction();
    try {
      const [items] = await connection.query(
        "SELECT id, name, unit, quantity, maximum_stock, unit_cost FROM inventory_items WHERE is_archived = FALSE ORDER BY id FOR UPDATE",
      );
      if (applyMode) {
        const file = path.join(backupDir, `inventory_items_before_undo_restock_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify(items, null, 2));
        console.log(`Saved the stock table before the undo: ${file}`);
      }
      const byId = new Map(items.map((i) => [Number(i.id), i]));
      const rows = [];
      let totalValue = 0;
      for (const old of before) {
        const item = byId.get(Number(old.id));
        if (!item) continue;
        const oldQty = Number(old.quantity);
        const oldMax = old.maximum_stock == null ? 0 : Number(old.maximum_stock);
        // Same maths as the restock, so we know exactly how much it added.
        const base = oldMax > 0 ? oldMax : oldQty;
        const target = Math.round(Math.max(oldQty, base * FACTOR) * 1e6) / 1e6;
        const added = Math.round((target - oldQty) * 1e6) / 1e6;
        if (added <= 0) continue;
        const now = Number(item.quantity);
        const remove = Math.min(added, now);
        const newQty = Math.round((now - remove) * 1e6) / 1e6;
        const newMax = Math.max(oldMax, 0);
        const value = round2(remove * Number(item.unit_cost));
        totalValue += remove * Number(item.unit_cost); // add the exact amount, so rounding per item cannot drift the books
        await connection.query("UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?", [newQty, newMax, item.id]);
        await connection.query(
          `INSERT INTO inventory_movements (
             inventory_item_id, user_id, movement_type, quantity_change, note,
             item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit,
             unit_cost_before, unit_cost_after
           ) VALUES (?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [item.id, admin.id, -remove, `Stock taken back (undo restock to ${FACTOR}x maximum)`, item.name, admin.display_name || "Admin", now, newQty, item.unit, item.unit_cost, item.unit_cost],
        );
        rows.push({ name: item.name, from: now, to: newQty, max: `${Number(item.maximum_stock)} -> ${newMax}`, unit: item.unit, value });
      }
      totalValue = round2(totalValue);
      if (totalValue >= 0.01) {
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock taken back: undo of the ${FACTOR}x maximum restock, ${rows.length} ingredients (₱${totalValue.toFixed(2)})`,
          idempotencyKey: UNDO_KEY,
          createdBy: Number(admin.id),
          lines: [
            { accountCode: "3010", debit: totalValue, credit: 0, lineMemo: "Owner's stock taken back" },
            { accountCode: "1050", debit: 0, credit: totalValue, lineMemo: "Stock removed" },
          ],
        });
      }
      const [[led]] = await connection.query(
        `SELECT COALESCE(SUM(jel.debit - jel.credit),0) bal FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id=jel.account_id WHERE coa.account_code='1050'`,
      );
      const [[live]] = await connection.query("SELECT COALESCE(SUM(quantity*unit_cost),0) val FROM inventory_items WHERE is_archived = FALSE");
      console.log(JSON.stringify({
        mode: applyMode ? "applied" : "dry-run (rolled back)",
        items: rows.length, removedValue: totalValue, ledger1050: round2(led.bal), liveStockValue: round2(live.val),
        booksMatch: Math.abs(round2(led.bal) - round2(live.val)) < 0.01,
        sample: rows.slice(0, 12),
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
