/**
 * One-off: replace the inflated stock values saved in the daily shift history
 * (store_daily_asset_snapshots) with values rebuilt from the real stock movements.
 *
 * For each snapshot it works out what the stock was worth at that moment WITHOUT the owner's
 * 3x-maximum restock / undo / "set to purchased" adjustments, by walking the real movements
 * (orders, restocks, spoilage, ...) back from the stock on the shelf now. Then it fixes:
 *   opening_inventory_value, opening_total_assets
 *   closing_inventory_value, closing_total_assets, net_asset_delta   (closed days only)
 * Cash, equipment, sales, profit and everything else are left alone.
 * Only rows that are clearly inflated (saved value is more than THRESHOLD above the rebuilt value) are changed.
 * Run the stock fix first (undoRestockToMultipleOfMax.js --remote --apply) so "stock now" is real.
 *
 *   node src/scripts/rebuildSnapshotInventoryValues.js                    local database, dry run (rolled back)
 *   node src/scripts/rebuildSnapshotInventoryValues.js --apply            local database, write
 *   node src/scripts/rebuildSnapshotInventoryValues.js --remote           Railway, dry run (hidden password prompt)
 *   node src/scripts/rebuildSnapshotInventoryValues.js --remote --apply   Railway, write
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const THRESHOLD = 2000;
const applyMode = process.argv.includes("--apply");
const remoteMode = process.argv.includes("--remote");

// Movement notes written by the one-off owner adjustments; they are not real shop activity.
const BOGUS_NOTE_PARTS = ["3x maximum", "set to what was bought"];
const isBogus = (note) => BOGUS_NOTE_PARTS.some((p) => String(note || "").toLowerCase().includes(p.toLowerCase()));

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
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
  await connection.beginTransaction();
  try {
    const [items] = await connection.query(
      "SELECT id, name, quantity, unit_cost FROM inventory_items WHERE is_archived = FALSE",
    );
    const [moves] = await connection.query(
      "SELECT inventory_item_id AS item_id, quantity_change, note, created_at FROM inventory_movements ORDER BY id",
    );
    const bogusTotal = new Map(); // item -> sum of owner-adjustment changes
    const real = new Map(); // item -> [{ at, change }]
    for (const m of moves) {
      const id = Number(m.item_id);
      if (isBogus(m.note)) {
        bogusTotal.set(id, (bogusTotal.get(id) || 0) + Number(m.quantity_change));
      } else {
        if (!real.has(id)) real.set(id, []);
        real.get(id).push({ at: new Date(m.created_at).getTime(), change: Number(m.quantity_change) });
      }
    }
    // Stock worth at time t, with the owner adjustments taken out (current unit cost, never below zero).
    const valueAt = (t) => {
      let total = 0;
      for (const it of items) {
        const id = Number(it.id);
        let qty = Number(it.quantity) - (bogusTotal.get(id) || 0);
        for (const m of real.get(id) || []) if (m.at > t) qty -= m.change;
        total += Math.max(0, qty) * Number(it.unit_cost);
      }
      return round2(total);
    };
    const nowValue = round2(items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_cost), 0));
    const nowClean = valueAt(Number.MAX_SAFE_INTEGER);

    const [snaps] = await connection.query(
      `SELECT id, DATE_FORMAT(business_date, '%Y-%m-%d') AS day, status, opening_inventory_value, opening_liquid_assets,
              opening_non_current_assets, opening_total_assets, closing_inventory_value, closing_liquid_assets,
              closing_non_current_assets, closing_total_assets, net_asset_delta, closed_at
         FROM store_daily_asset_snapshots ORDER BY business_date`,
    );
    const rows = [];
    const backup = [];
    for (const s of snaps) {
      const [[firstShift]] = await connection.query(
        "SELECT MIN(opened_at) AS at FROM cashier_sessions WHERE opened_at >= CONCAT(?, ' 00:00:00') AND opened_at <= CONCAT(?, ' 23:59:59')",
        [s.day, s.day],
      );
      const openAt = firstShift?.at ? new Date(firstShift.at).getTime() : new Date(`${s.day}T00:00:00`).getTime();
      const newOpen = valueAt(openAt);
      const sets = {};
      const oldOpen = Number(s.opening_inventory_value);
      if (oldOpen - newOpen > THRESHOLD) {
        sets.opening_inventory_value = newOpen;
        sets.opening_total_assets = round2(Number(s.opening_liquid_assets) + newOpen + Number(s.opening_non_current_assets));
      }
      let newClose = null;
      const oldClose = s.closing_inventory_value == null ? null : Number(s.closing_inventory_value);
      if (oldClose != null && s.closed_at) {
        newClose = valueAt(new Date(s.closed_at).getTime());
        if (oldClose - newClose > THRESHOLD) {
          sets.closing_inventory_value = newClose;
          sets.closing_total_assets = round2(Number(s.closing_liquid_assets) + newClose + Number(s.closing_non_current_assets));
        }
      }
      // Net change depends on both ends, so recompute it whenever either end moved.
      if (Object.keys(sets).length && oldClose != null) {
        const openTotal = sets.opening_total_assets ?? Number(s.opening_total_assets);
        const closeTotal = sets.closing_total_assets ?? Number(s.closing_total_assets);
        sets.net_asset_delta = round2(closeTotal - openTotal);
      }
      rows.push({
        day: s.day, status: s.status,
        openingWas: oldOpen, openingNow: sets.opening_inventory_value ?? oldOpen,
        closingWas: oldClose, closingNow: sets.closing_inventory_value ?? oldClose,
        changeWas: s.net_asset_delta == null ? null : Number(s.net_asset_delta), changeNow: sets.net_asset_delta ?? (s.net_asset_delta == null ? null : Number(s.net_asset_delta)),
        rebuiltOpen: newOpen, rebuiltClose: newClose,
      });
      if (Object.keys(sets).length) {
        backup.push({ ...s });
        const cols = Object.keys(sets);
        await connection.query(
          `UPDATE store_daily_asset_snapshots SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
          [...cols.map((c) => sets[c]), s.id],
        );
      }
    }
    console.table(rows);
    console.log(JSON.stringify({
      mode: applyMode ? "applied" : "dry-run (rolled back)",
      stockOnShelfNow: nowValue, stockNowWithoutOwnerAdjustments: nowClean,
      snapshotsChanged: backup.length,
      note: "If 'stockOnShelfNow' is still far above 'stockNowWithoutOwnerAdjustments', fix the stock first (undoRestockToMultipleOfMax.js).",
    }, null, 2));
    if (applyMode && backup.length) {
      const dir = path.resolve(process.cwd(), "..", "database", "backups");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `snapshots_before_rebuild_${dbRow.name}_${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(backup, null, 2));
      console.log(`Saved the old snapshot rows: ${file}`);
    }
    if (applyMode) await connection.commit(); else await connection.rollback();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
} finally {
  connection.release();
  await pool.end();
}
