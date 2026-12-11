/**
 * One-off: set every ingredient's "In stock now" to what its purchase record says was bought,
 * i.e. packs x amount in each pack (the "You bought ... pcs" box on the Edit inventory item form).
 * Example: Burger Bun, 2 packs x 10 pcs -> 20 pcs.
 *
 * "Most you want to keep" (maximum stock) is set to the same number as "In stock now".
 * Items with no purchase price or no pack info are skipped and listed.
 * The change in stock value is booked against the owner's capital (3010), so profit is untouched
 * and the stock books keep matching the Inventory page.
 *
 *   node src/scripts/resetStockToPurchased.js                    local database, dry run (rolled back)
 *   node src/scripts/resetStockToPurchased.js --apply            local database, write
 *   node src/scripts/resetStockToPurchased.js --remote           Railway, dry run (asks host/user/password, hidden)
 *   node src/scripts/resetStockToPurchased.js --remote --apply   Railway, write
 *
 * It runs once per database (the journal entry's idempotency key stops a second run).
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const KEY = "reset:2026-12-11:stock_to_purchased";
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
  process.env.DB_HOST = await ask("Host", { fallback: "monorail.proxy.rlwy.net" });
  process.env.DB_PORT = await ask("Port", { fallback: "52045" });
  process.env.DB_USER = await ask("User", { fallback: "root" });
  process.env.DB_NAME = await ask("Database", { fallback: "amaya" });
  process.env.DB_PASSWORD = await ask("Password (hidden)", { hidden: true });
}

const { default: pool } = await import("../database.js");
const { postBalancedEntry, round2 } = await import("../utils/ledgerService.js");

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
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
        `SELECT id, name, unit, quantity, maximum_stock, unit_cost, purchase_price, package_quantity, package_unit, contents_per_package
           FROM inventory_items WHERE is_archived = FALSE ORDER BY id FOR UPDATE`,
      );
      if (applyMode) {
        const dir = path.resolve(process.cwd(), "..", "database", "backups");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `inventory_items_before_reset_to_purchased_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify(items, null, 2));
        console.log(`Saved the stock table before the change: ${file}`);
      }
      const rows = [];
      const skipped = [];
      let net = 0; // positive = stock goes up, negative = stock goes down
      for (const item of items) {
        const packs = Number(item.package_quantity);
        const per = Number(item.contents_per_package);
        const price = Number(item.purchase_price);
        if (!(price > 0) || !(packs > 0) || !(per > 0)) {
          skipped.push(`${item.name} (no purchase price or pack info)`);
          continue;
        }
        const qty = Number(item.quantity);
        const target = Math.round(packs * per * 1e6) / 1e6;
        const change = Math.round((target - qty) * 1e6) / 1e6;
        const maxNow = item.maximum_stock == null ? null : Number(item.maximum_stock);
        if (change === 0 && maxNow === target) continue;
        net += change * Number(item.unit_cost);
        // "Most you want to keep" is set to the same number as "In stock now".
        await connection.query("UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?", [target, target, item.id]);
        if (change !== 0) await connection.query(
          `INSERT INTO inventory_movements (
             inventory_item_id, user_id, movement_type, quantity_change, note,
             item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit,
             unit_cost_before, unit_cost_after
           ) VALUES (?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [item.id, admin.id, change, "Stock set to what was bought (packs x amount in each pack)", item.name, admin.display_name || "Admin", qty, target, item.unit, item.unit_cost, item.unit_cost],
        );
        rows.push({ item: item.name, was: qty, now: target, maxWas: maxNow, maxNow: target, unit: item.unit, packs: `${packs} x ${per}` });
      }
      const amount = round2(Math.abs(net));
      if (amount >= 0.01) {
        const up = net > 0;
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock set to purchased amounts: ${rows.length} ingredients (${up ? "+" : "-"}₱${amount.toFixed(2)})`,
          idempotencyKey: KEY,
          createdBy: Number(admin.id),
          lines: [
            { accountCode: up ? "1050" : "3010", debit: amount, credit: 0, lineMemo: up ? "Stock supplied by owner" : "Owner's stock taken back" },
            { accountCode: up ? "3010" : "1050", debit: 0, credit: amount, lineMemo: up ? "Owner's capital" : "Stock removed" },
          ],
        });
      }
      const [[led]] = await connection.query(
        `SELECT COALESCE(SUM(jel.debit - jel.credit),0) bal FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id=jel.account_id WHERE coa.account_code='1050'`,
      );
      const [[live]] = await connection.query("SELECT COALESCE(SUM(quantity*unit_cost),0) val FROM inventory_items WHERE is_archived = FALSE");
      console.table(rows);
      if (skipped.length) console.log("Skipped (left as they are):", skipped);
      console.log(JSON.stringify({
        mode: applyMode ? "applied" : "dry-run (rolled back)",
        changed: rows.length, skipped: skipped.length, valueChange: round2(net),
        ledger1050: round2(led.bal), liveStockValue: round2(live.val),
        booksMatch: Math.abs(round2(led.bal) - round2(live.val)) < 0.05,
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
