/**
 * One-off: set "Most you want to keep" (maximum_stock) equal to "In stock now" (quantity)
 * for every active ingredient. Only the maximum changes: no stock movement, no journal entry,
 * so profit and the stock books are untouched. Safe to run twice.
 *
 *   node src/scripts/matchMaxToStock.js                    local database, dry run (rolled back)
 *   node src/scripts/matchMaxToStock.js --apply            local database, write
 *   node src/scripts/matchMaxToStock.js --remote           Railway, dry run (asks for the password, hidden)
 *   node src/scripts/matchMaxToStock.js --remote --apply   Railway, write
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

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

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
  await connection.beginTransaction();
  try {
    const [items] = await connection.query(
      "SELECT id, name, unit, quantity, maximum_stock FROM inventory_items WHERE is_archived = FALSE ORDER BY id FOR UPDATE",
    );
    if (applyMode) {
      const dir = path.resolve(process.cwd(), "..", "database", "backups");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `inventory_items_before_match_max_${dbRow.name}_${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(items, null, 2));
      console.log(`Saved the stock table before the change: ${file}`);
    }
    const rows = [];
    for (const item of items) {
      const qty = Number(item.quantity);
      const max = item.maximum_stock == null ? null : Number(item.maximum_stock);
      if (max === qty) continue;
      await connection.query("UPDATE inventory_items SET maximum_stock = ? WHERE id = ?", [qty, item.id]);
      rows.push({ item: item.name, inStock: qty, maxWas: max, maxNow: qty, unit: item.unit });
    }
    console.table(rows);
    console.log(JSON.stringify({ mode: applyMode ? "applied" : "dry-run (rolled back)", changed: rows.length, total: items.length }, null, 2));
    if (applyMode) await connection.commit(); else await connection.rollback();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
} finally {
  connection.release();
  await pool.end();
}
