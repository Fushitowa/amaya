/**
 * READ-ONLY report. Changes nothing. Saves what the records hold about ingredients, stock movements
 * and the money books to database/backups/report_ingredient_history_<db>_<time>.json, so it can be
 * studied before any correction is planned.
 *
 *   node src/scripts/reportIngredientHistory.js            local database
 *   node src/scripts/reportIngredientHistory.js --remote   Railway (asks for the password, hidden)
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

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

try {
  await pool.query("SET SESSION TRANSACTION READ ONLY");
  const [[dbRow]] = await pool.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"} (read-only).`);
  const SINCE = "2026-11-30 00:00:00"; // UTC, a little before Dec 2 Manila so nothing is missed

  const [items] = await pool.query(
    `SELECT id, name, category, unit, quantity, maximum_stock, unit_cost, purchase_price, package_quantity, contents_per_package, created_at, updated_at
       FROM inventory_items WHERE is_archived = FALSE ORDER BY id`,
  );
  const [usagePerDay] = await pool.query(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, inventory_item_id AS item_id,
            SUM(quantity_used) AS used, COUNT(*) AS line_count
       FROM order_inventory_consumptions WHERE reversed_at IS NULL AND created_at >= ?
      GROUP BY day, inventory_item_id ORDER BY day, inventory_item_id`, [SINCE],
  );
  const [movements] = await pool.query(
    `SELECT id, inventory_item_id AS item_id, movement_type AS type, quantity_change AS change_qty, before_quantity AS before_qty,
            after_quantity AS after_qty, batch_cost, note, DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s') AS at_manila
       FROM inventory_movements WHERE created_at >= ? ORDER BY id`, [SINCE],
  ).catch(async () => (await pool.query(
    `SELECT id, inventory_item_id AS item_id, movement_type AS type, quantity_change AS change_qty, before_quantity AS before_qty,
            after_quantity AS after_qty, note, DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s') AS at_manila
       FROM inventory_movements WHERE created_at >= ? ORDER BY id`, [SINCE],
  )));
  const [movementCounts] = await pool.query(
    `SELECT movement_type AS type, DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS n, SUM(quantity_change) AS total_change
       FROM inventory_movements WHERE created_at >= ? GROUP BY type, day ORDER BY day, type`, [SINCE],
  );
  const [entries] = await pool.query(
    "SELECT * FROM journal_entries WHERE created_at >= ? ORDER BY id", [SINCE],
  );
  const [lines] = await pool.query(
    `SELECT jel.*, coa.account_code, coa.account_name FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       JOIN journal_entries je ON je.id = jel.journal_entry_id WHERE je.created_at >= ? ORDER BY jel.id`, [SINCE],
  );
  const [balances] = await pool.query(
    `SELECT coa.account_code, coa.account_name, SUM(jel.debit) AS debit, SUM(jel.credit) AS credit
       FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id
      GROUP BY coa.account_code, coa.account_name ORDER BY coa.account_code`,
  );
  const [ordersPerDay] = await pool.query(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS orders FROM orders WHERE created_at >= ? GROUP BY day ORDER BY day`, [SINCE],
  );

  const out = { generatedAt: new Date().toISOString(), database: dbRow.name, items, usagePerDay, movements, movementCounts, entries, lines, balances, ordersPerDay };
  const dir = path.resolve(process.cwd(), "..", "database", "backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `report_ingredient_history_${dbRow.name}_${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`Saved the report: ${file}`);
  console.log(JSON.stringify({
    items: items.length, usageRows: usagePerDay.length, movements: movements.length,
    journalEntries: entries.length, journalLines: lines.length, orderDays: ordersPerDay,
  }, null, 2));
} finally {
  await pool.end();
}
