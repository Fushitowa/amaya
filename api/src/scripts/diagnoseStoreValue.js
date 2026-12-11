/**
 * Read-only check of where the store's value comes from. Writes nothing.
 * Shows the scripted owner top-ups, what removing them would leave on the shelf, whether the stock
 * books (1050) match the Inventory page, the Daily Cash & Stock Check rows and the open shifts.
 *
 *   node src/scripts/diagnoseStoreValue.js            local database
 *   node src/scripts/diagnoseStoreValue.js --remote   Railway (asks host/user/password, hidden)
 */
import "dotenv/config";
import readline from "node:readline";

const remoteMode = process.argv.includes("--remote");

const TOPUP_KEYS = ["topup:2026-12-06:owner_stock_x5", "topup:2026-12-11:owner_stock_3x_max"];
const TOPUP_NOTES = ["Stock added by owner (top-up to 5x)", "Stock added by owner (restock to 3x maximum)"];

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

const { default: pool } = await import("../database.js");
const { round2 } = await import("../utils/ledgerService.js");

const marks = (list) => list.map(() => "?").join(",");

try {
  const [[dbRow]] = await pool.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"} (read only).\n`);

  const [entries] = await pool.query(
    `SELECT je.id, je.idempotency_key, je.entry_date, je.memo, SUM(jel.debit) AS amount
       FROM journal_entries je JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
      WHERE je.idempotency_key IN (${marks(TOPUP_KEYS)})
      GROUP BY je.id, je.idempotency_key, je.entry_date, je.memo`,
    TOPUP_KEYS,
  );
  console.log("Scripted owner top-up journal entries:");
  console.table(entries.map((e) => ({ id: e.id, key: e.idempotency_key, date: e.entry_date, amount: round2(e.amount) })));

  const [moves] = await pool.query(
    `SELECT m.inventory_item_id, ii.name, ii.unit, ii.quantity, ii.maximum_stock, ii.unit_cost,
            SUM(m.quantity_change) AS added, COUNT(*) AS moves
       FROM inventory_movements m JOIN inventory_items ii ON ii.id = m.inventory_item_id
      WHERE m.movement_type = 'adjustment' AND m.order_id IS NULL AND m.note IN (${marks(TOPUP_NOTES)})
      GROUP BY m.inventory_item_id, ii.name, ii.unit, ii.quantity, ii.maximum_stock, ii.unit_cost
      ORDER BY ii.name`,
    TOPUP_NOTES,
  );
  let removedValue = 0;
  const preview = moves.map((m) => {
    const qty = Number(m.quantity);
    const added = Number(m.added);
    const after = Math.max(0, Math.round((qty - added) * 1e6) / 1e6);
    removedValue += (qty - after) * Number(m.unit_cost);
    return { item: m.name, unit: m.unit, now: qty, addedByScripts: added, afterRemoval: after, wouldGoBelowZero: qty - added < 0 };
  });
  console.log(`\nItems touched by the top-ups: ${moves.length}. Stock value that would be removed: ₱${round2(removedValue).toFixed(2)}`);
  console.table(preview);

  const [[led]] = await pool.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS bal FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
  );
  const [[live]] = await pool.query("SELECT COALESCE(SUM(quantity * unit_cost), 0) AS val FROM inventory_items WHERE is_archived = FALSE");
  const [[tb]] = await pool.query("SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM journal_entry_lines");
  console.log("\nBooks check:");
  console.table([{
    stockBooks1050: round2(led.bal),
    inventoryPage: round2(live.val),
    gap: round2(Number(live.val) - Number(led.bal)),
    trialBalanceBalanced: Math.abs(Number(tb.d) - Number(tb.c)) < 0.005,
  }]);

  const [snaps] = await pool.query(
    `SELECT DATE_FORMAT(business_date, '%Y-%m-%d') AS day, status, opening_total_assets, closing_total_assets, net_asset_delta, gross_sales
       FROM store_daily_asset_snapshots ORDER BY business_date`,
  );
  console.log("\nDaily Cash & Stock Check rows:");
  console.table(snaps);

  const [open] = await pool.query(
    "SELECT id, cashier_name_snapshot AS cashier, opened_at, opening_float FROM cashier_sessions WHERE status = 'open' ORDER BY opened_at",
  );
  console.log("\nShifts still open:");
  console.table(open);
} finally {
  await pool.end();
}
