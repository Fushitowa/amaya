/**
 * One-off: erase the two scripted owner stock top-ups as if they never happened, then recompute the
 * Daily Cash & Stock Check rows from the books.
 *
 * The top-ups (topUpStockAsOwner.js, x5 on 2026-12-06, and restockToMultipleOfMax.js, 3x maximum on
 * 2026-12-11) were not real purchases. They pushed the stock value from about ₱7k to over ₱120k.
 *
 * What it does, in ONE transaction (all or nothing):
 *   1. Lowers each item's quantity by exactly what the top-ups added (never below 0) and puts a
 *      sensible maximum stock back. Unit cost is not touched (the top-ups used the same cost).
 *   2. Deletes the top-up stock movements and their journal entries (Dr 1050 / Cr 3010).
 *   3. Recomputes every Daily Cash & Stock Check row's opening and closing value from the books as
 *      they stood on that day (sales, COGS, profit and drawer figures are kept as they are).
 *   4. Checks the stock books still match the Inventory page and every entry balances, or rolls back.
 * Orders, sales, COGS, real restocks, waste, payroll and the cash drawer are not touched.
 *
 *   node src/scripts/undoOwnerStockTopUps.js                         local database, dry run (rolled back)
 *   node src/scripts/undoOwnerStockTopUps.js --apply                 local database, write
 *   node src/scripts/undoOwnerStockTopUps.js --remote                Railway, dry run
 *   node src/scripts/undoOwnerStockTopUps.js --remote --apply        Railway, write
 *   add --backup <file>  the inventory_items JSON restockToMultipleOfMax.js saved before it ran,
 *                        to restore those items' maximum stock exactly
 *
 * Before writing it saves every row it changes or deletes to database/backups/.
 * Running it again does nothing: once the top-ups are gone there is nothing left to undo.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const TOPUP_KEYS = ["topup:2026-12-06:owner_stock_x5", "topup:2026-12-11:owner_stock_3x_max"];
const NOTE_X5 = "Stock added by owner (top-up to 5x)";
const NOTE_3X = "Stock added by owner (restock to 3x maximum)";
const TOPUP_NOTES = [NOTE_X5, NOTE_3X];

const applyMode = process.argv.includes("--apply");
const remoteMode = process.argv.includes("--remote");
const backupArgIndex = process.argv.indexOf("--backup");
const backupFile = backupArgIndex > -1 ? process.argv[backupArgIndex + 1] : null;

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
const { round2 } = await import("../utils/ledgerService.js");
const { getAssetTotalsAsOf, nextDateOnly } = await import("../services/financesReportService.js");

const marks = (list) => list.map(() => "?").join(",");
const round6 = (value) => Math.round(Number(value) * 1e6) / 1e6;

let backupMaxById = new Map();
if (backupFile) {
  const rows = JSON.parse(fs.readFileSync(path.resolve(backupFile), "utf8"));
  backupMaxById = new Map(rows.map((row) => [Number(row.id), row.maximum_stock == null ? null : Number(row.maximum_stock)]));
  console.log(`Read ${rows.length} items from the backup ${backupFile}.`);
}

/** Count rows in `table` whose `column` points at one of `ids`. A table that does not exist counts 0. */
async function countRefs(connection, table, column, ids) {
  if (!ids.length) return 0;
  try {
    const [[row]] = await connection.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${marks(ids)})`, ids);
    return Number(row.n);
  } catch (error) {
    if (Number(error?.errno) === 1146 || Number(error?.errno) === 1054) return 0;
    throw error;
  }
}

async function booksState(connection) {
  const [[led]] = await connection.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS bal FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
  );
  const [[view]] = await connection.query(
    `SELECT COALESCE(v.current_balance, 0) AS bal FROM chart_of_accounts coa
       LEFT JOIN view_account_balances v ON v.id = coa.id WHERE coa.account_code = '1050'`,
  );
  const [[live]] = await connection.query("SELECT COALESCE(SUM(quantity * unit_cost), 0) AS val FROM inventory_items WHERE is_archived = FALSE");
  const [[unbalanced]] = await connection.query(
    `SELECT COUNT(*) AS n FROM (SELECT journal_entry_id FROM journal_entry_lines
       GROUP BY journal_entry_id HAVING ABS(SUM(debit) - SUM(credit)) > 0.004) t`,
  );
  const [[tb]] = await connection.query("SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM journal_entry_lines");
  return {
    ledger1050: round2(led.bal),
    view1050: round2(view.bal),
    inventoryPage: round2(live.val),
    gap: round2(Number(live.val) - Number(led.bal)),
    unbalancedEntries: Number(unbalanced.n),
    trialBalanceDiff: round2(Number(tb.d) - Number(tb.c)),
  };
}

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}. Mode: ${applyMode ? "APPLY (writes)" : "dry run (rolled back)"}.\n`);

  await connection.beginTransaction();
  try {
    const before = await booksState(connection);

    const [entries] = await connection.query(
      `SELECT * FROM journal_entries WHERE idempotency_key IN (${marks(TOPUP_KEYS)}) ORDER BY id FOR UPDATE`,
      TOPUP_KEYS,
    );
    const [moves] = await connection.query(
      `SELECT * FROM inventory_movements
        WHERE movement_type = 'adjustment' AND order_id IS NULL AND note IN (${marks(TOPUP_NOTES)})
        ORDER BY id FOR UPDATE`,
      TOPUP_NOTES,
    );
    if (!entries.length && !moves.length) {
      console.log(JSON.stringify({ mode: "skipped", reason: "No scripted top-ups left. Nothing to undo." }));
      await connection.rollback();
    } else {
      const entryIds = entries.map((e) => Number(e.id));
      const moveIds = moves.map((m) => Number(m.id));
      const [entryLines] = entryIds.length
        ? await connection.query(`SELECT * FROM journal_entry_lines WHERE journal_entry_id IN (${marks(entryIds)})`, entryIds)
        : [[]];

      // Stop if anything else in the books points at these rows: they must be stand-alone top-ups.
      const refs = {
        payables: await countRefs(connection, "financial_payables", "incurred_journal_entry_id", entryIds),
        payrollAccrual: await countRefs(connection, "payroll_runs", "accrual_journal_entry_id", entryIds),
        payrollVoid: await countRefs(connection, "payroll_runs", "void_journal_entry_id", entryIds),
        payrollPayment: await countRefs(connection, "payroll_lines", "payment_journal_entry_id", entryIds),
        payroll13th: await countRefs(connection, "payroll_lines", "thirteenth_payment_journal_entry_id", entryIds),
        utilityParts: await countRefs(connection, "utility_bill_parts", "journal_entry_id", entryIds),
        reversals: await countRefs(connection, "journal_entries", "reverses_entry_id", entryIds),
        entriesOnMoves: await countRefs(connection, "journal_entries", "inventory_movement_id", moveIds),
        movesReversedByThese: await countRefs(connection, "inventory_movements", "reversed_by_movement_id", moveIds),
      };
      const reversedTopUps = moves.filter((m) => m.reversed_by_movement_id != null).length;
      if (Object.values(refs).some((n) => n > 0) || reversedTopUps > 0) {
        throw new Error(`Other records point at the top-ups, so nothing was changed: ${JSON.stringify({ ...refs, reversedTopUps })}`);
      }

      // The moves must add up to the journal amounts (each script booked one entry for its moves).
      const entryAmount = round2(entryLines.reduce((sum, l) => sum + Number(l.debit || 0), 0));
      const moveValue = round2(moves.reduce((sum, m) => sum + round2(Number(m.quantity_change) * Number(m.unit_cost_before || 0)), 0));
      if (Math.abs(entryAmount - moveValue) >= 1) {
        throw new Error(`The top-up moves (₱${moveValue}) do not match their journal entries (₱${entryAmount}). Nothing was changed.`);
      }

      // Per item: what the top-ups added, and the earliest and 3x moves.
      const byItem = new Map();
      for (const m of moves) {
        const id = Number(m.inventory_item_id);
        const entry = byItem.get(id) || { added: 0, first: m, threeX: null, hasX5: false };
        entry.added = round6(entry.added + Number(m.quantity_change));
        if (m.note === NOTE_3X) entry.threeX = m;
        if (m.note === NOTE_X5) entry.hasX5 = true;
        byItem.set(id, entry);
      }
      const itemIds = [...byItem.keys()];
      const [items] = await connection.query(
        `SELECT * FROM inventory_items WHERE id IN (${marks(itemIds)}) ORDER BY id FOR UPDATE`,
        itemIds,
      );
      const [snapshots] = await connection.query("SELECT *, DATE_FORMAT(business_date, '%Y-%m-%d') AS business_day FROM store_daily_asset_snapshots ORDER BY business_date FOR UPDATE");

      if (applyMode) {
        const dir = path.resolve(process.cwd(), "..", "database", "backups");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `undo_owner_topups_backup_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify({ items, moves, entries, entryLines, snapshots }, null, 2));
        console.log(`Saved every row this run changes or deletes: ${file}\n`);
      }

      // 1. Stock back to what real purchases and sales leave, and a sensible maximum.
      const changes = [];
      for (const item of items) {
        const info = byItem.get(Number(item.id));
        const qty = Number(item.quantity);
        const newQty = Math.max(0, round6(qty - info.added));
        let newMax;
        if (!info.hasX5 && backupMaxById.has(Number(item.id))) {
          newMax = backupMaxById.get(Number(item.id));
        } else if (!info.hasX5 && info.threeX) {
          // 3x run: target = 3 x (old maximum, or the quantity when there was none).
          newMax = round6(Number(info.threeX.after_quantity) / 3);
        } else {
          // x5 run: the old maximum was not kept, so use the quantity on hand before the top-up.
          newMax = round6(Number(info.first.before_quantity));
        }
        if (newMax != null) newMax = newMax > 0 ? Math.max(newMax, newQty) : (newQty > 0 ? newQty : null);
        await connection.query("UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?", [newQty, newMax, item.id]);
        changes.push({
          item: item.name,
          unit: item.unit,
          qtyNow: qty,
          qtyAfter: newQty,
          clampedAtZero: qty - info.added < 0,
          maxNow: item.maximum_stock == null ? null : Number(item.maximum_stock),
          maxAfter: newMax,
          valueRemoved: round2((qty - newQty) * Number(item.unit_cost)),
        });
      }

      // 2. Remove the top-up moves and journal entries (lines first: the foreign key needs it).
      //    Triggers from migrations 057 and 058 keep the balance cache and movement counts right.
      if (moveIds.length) await connection.query(`DELETE FROM inventory_movements WHERE id IN (${marks(moveIds)})`, moveIds);
      if (entryIds.length) {
        await connection.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${marks(entryIds)})`, entryIds);
        await connection.query(`DELETE FROM journal_entries WHERE id IN (${marks(entryIds)})`, entryIds);
      }

      // 3. Each day's opening and closing value from the books as they stood on that day.
      const snapRows = [];
      for (const snap of snapshots) {
        const day = snap.business_day;
        const opening = await getAssetTotalsAsOf(connection, `${day} 00:00:00`);
        const hasClosing = snap.closing_total_assets != null;
        const closing = hasClosing ? await getAssetTotalsAsOf(connection, `${nextDateOnly(day)} 00:00:00`) : null;
        const delta = hasClosing ? round2(closing.total - opening.total) : null;
        await connection.query(
          `UPDATE store_daily_asset_snapshots
              SET opening_liquid_assets = ?, opening_inventory_value = ?, opening_non_current_assets = ?, opening_total_assets = ?,
                  closing_liquid_assets = ?, closing_inventory_value = ?, closing_non_current_assets = ?, closing_total_assets = ?,
                  net_asset_delta = ?
            WHERE id = ?`,
          [
            opening.liquid, opening.inventory, opening.equipment, opening.total,
            hasClosing ? closing.liquid : null, hasClosing ? closing.inventory : null,
            hasClosing ? closing.equipment : null, hasClosing ? closing.total : null,
            delta, snap.id,
          ],
        );
        snapRows.push({
          day,
          status: snap.status,
          openingWas: round2(snap.opening_total_assets),
          openingNow: opening.total,
          closingWas: hasClosing ? round2(snap.closing_total_assets) : null,
          closingNow: hasClosing ? closing.total : null,
          changeNow: delta,
          sales: round2(snap.gross_sales),
        });
      }

      // 4. Safety checks. Any failure rolls everything back.
      const after = await booksState(connection);
      const problems = [];
      if (Math.abs(after.gap) > Math.max(1, Math.abs(before.gap) + 0.01)) problems.push(`stock books and Inventory page differ by ₱${after.gap}`);
      if (Math.abs(after.view1050 - after.ledger1050) >= 0.01) problems.push(`balance cache for 1050 (₱${after.view1050}) differs from the ledger (₱${after.ledger1050})`);
      if (after.unbalancedEntries > before.unbalancedEntries) problems.push(`${after.unbalancedEntries} journal entries do not balance`);
      if (Math.abs(after.trialBalanceDiff) >= 0.01) problems.push(`trial balance is off by ₱${after.trialBalanceDiff}`);

      console.log(`Items changed: ${changes.length}. Stock value removed: ₱${round2(changes.reduce((s, c) => s + c.valueRemoved, 0)).toFixed(2)}`);
      console.table(changes);
      console.log("\nDaily Cash & Stock Check rows (was -> now):");
      console.table(snapRows);
      console.log("\nBooks before -> after:");
      console.table([{ when: "before", ...before }, { when: "after", ...after }]);

      if (problems.length) {
        throw new Error(`Safety check failed, nothing was changed: ${problems.join("; ")}`);
      }
      if (applyMode) {
        await connection.commit();
        console.log("\nDone. The scripted top-ups are gone and the daily rows were recomputed.");
      } else {
        await connection.rollback();
        console.log("\nDry run only: everything above was rolled back. Add --apply to write it.");
      }
    }
  } catch (error) {
    await connection.rollback();
    throw error;
  }
} finally {
  connection.release();
  await pool.end();
}
