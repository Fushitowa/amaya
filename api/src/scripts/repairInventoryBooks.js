/**
 * One-time repair of the inventory books (December 2026).
 *
 * What went wrong:
 *   1. Stock top-ups made by editing an item were booked Dr 1050 / Cr 6031 ("stock found at a
 *      recount"). 6031 is part of ingredient cost, so profit was overstated by that amount.
 *   2. On 2026-12-03 every item's quantity was set straight in the database to 10x its maximum
 *      stock for testing. No journal entry was made, and the opening stock was never booked, so
 *      ledger 1050 (stock value in the books) is far from the Inventory page.
 *
 * What this does, in ONE transaction:
 *   A. Cancels every old item-edit entry on 6031 (a mirror reversal) and books it again as stock
 *      supplied by the owner (Dr 1050 / Cr 3010). The stock value stays; profit drops back to the
 *      real figure.
 *   B. Puts each boosted item back to its real amount:
 *        real = amount before the boost + every logged movement since the boost.
 *      The before-boost amounts come from the backup JSON. An item that would go below 0 is set
 *      to 0 and listed. maximum_stock goes back to the backup value. Each change is logged in
 *      inventory_movements.
 *   C. Books the stock the store really has: one opening entry Dr/Cr 1050 against 3010 so that
 *      ledger 1050 equals SUM(quantity x unit_cost) on the Inventory page.
 *
 * Usage (from api/):
 *   node src/scripts/repairInventoryBooks.js --backup <path-to-inventory_backup.json>            dry run
 *   node src/scripts/repairInventoryBooks.js --backup <path> --apply                             write
 *   Optional: --boost-cutoff "2026-12-02 18:45:00"   movements after this time count as "since the boost"
 * DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME from the environment win over api/.env.
 */
import "dotenv/config";
import fs from "node:fs";
import pool from "../database.js";
import { postBalancedEntry, round2 } from "../utils/ledgerService.js";

const args = process.argv.slice(2);
const argValue = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const applyMode = args.includes("--apply");
const backupPath = argValue("--backup");
const boostCutoff = argValue("--boost-cutoff", "2026-12-02 18:45:00");
const BOOST_FACTOR = 10;
const OPENING_KEY = "repair:2026-12:inventory_books:opening_stock";

if (!backupPath) {
  console.error("Pass --backup <path to inventory_backup_2026-12-03.json>.");
  process.exit(1);
}
const backupRows = JSON.parse(fs.readFileSync(backupPath, "utf8"));
const backupById = new Map(backupRows.map((row) => [Number(row.id), {
  quantity: Number(row.quantity),
  maximumStock: row.maximum_stock == null ? null : Number(row.maximum_stock),
}]));

const ledger1050 = async (connection) => {
  const [[row]] = await connection.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS bal
       FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.account_code = '1050'`,
  );
  return round2(row.bal);
};
const liveStockValue = async (connection) => {
  const [[row]] = await connection.query(
    "SELECT COALESCE(SUM(quantity * unit_cost), 0) AS val FROM inventory_items WHERE is_archived = FALSE",
  );
  return round2(row.val);
};
const accountNet = async (connection, code) => {
  const [[row]] = await connection.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS net
       FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.account_code = ?`,
    [code],
  );
  return round2(row.net);
};

const connection = await pool.getConnection();
try {
  const [[adminUser]] = await connection.query("SELECT id, display_name FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
  if (!adminUser) throw new Error("No admin user found to record the repair under.");
  const actorId = Number(adminUser.id);

  const [[alreadyDone]] = await connection.query("SELECT id FROM journal_entries WHERE idempotency_key = ? LIMIT 1", [OPENING_KEY]);
  if (alreadyDone) {
    console.log(JSON.stringify({ mode: "skipped", reason: `Repair already applied (journal entry ${alreadyDone.id}).` }, null, 2));
    process.exitCode = 0;
  } else {
    await connection.beginTransaction();
    try {
      const before = {
        ledger1050: await ledger1050(connection),
        liveStockValue: await liveStockValue(connection),
        net6031: await accountNet(connection, "6031"),
        net3010: await accountNet(connection, "3010"),
      };

      // A. Old item-edit credits on 6031 (the edit route used to write memos starting "Manual ").
      const [edit6031] = await connection.query(
        `SELECT je.id, je.memo, je.entry_date, SUM(jel.credit - jel.debit) AS net_credit
           FROM journal_entries je
           JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
           JOIN chart_of_accounts coa ON coa.id = jel.account_id
          WHERE coa.account_code = '6031'
            AND je.entry_type = 'adjustment'
            AND je.memo LIKE 'Manual %'
            AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = je.id)
          GROUP BY je.id, je.memo, je.entry_date
         HAVING ABS(net_credit) >= 0.01
          ORDER BY je.id`,
      );
      // Each old entry is cancelled outright (a mirror entry marked as its reversal) and booked again
      // correctly, so every report reads it right: the stock came from the owner, not a purchase
      // and not a recount.
      const reclassified = [];
      for (const entry of edit6031) {
        const amount = round2(Math.abs(Number(entry.net_credit)));
        const wasCredit = Number(entry.net_credit) > 0;
        const [origLines] = await connection.query(
          `SELECT coa.account_code, jel.debit, jel.credit
             FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE jel.journal_entry_id = ?`,
          [entry.id],
        );
        await postBalancedEntry(connection, {
          entryType: "void_reversal",
          memo: `Cancel #${entry.id}: a stock top-up was booked as a recount (books repair)`,
          reversesEntryId: Number(entry.id),
          isReversal: true,
          idempotencyKey: `repair:2026-12:reclass6031:${entry.id}`,
          // Same date as the entry it fixes, so reports for that day show the corrected profit.
          entryDate: entry.entry_date,
          createdBy: actorId,
          lines: origLines.map((line) => ({
            accountCode: line.account_code,
            debit: Number(line.credit),
            credit: Number(line.debit),
            lineMemo: `Cancel #${entry.id}`,
          })),
        });
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock added by owner (re-booked from #${entry.id}): ${String(entry.memo).replace(/^Manual [^:]*:\s*/, "")}`.slice(0, 255),
          idempotencyKey: `repair:2026-12:rebook_owner:${entry.id}`,
          entryDate: entry.entry_date,
          createdBy: actorId,
          lines: wasCredit
            ? [
                { accountCode: "1050", debit: amount, credit: 0, lineMemo: "Stock supplied by owner" },
                { accountCode: "3010", debit: 0, credit: amount, lineMemo: "Owner's capital" },
              ]
            : [
                { accountCode: "3010", debit: amount, credit: 0, lineMemo: "Stock taken back by owner" },
                { accountCode: "1050", debit: 0, credit: amount, lineMemo: "Stock removed" },
              ],
        });
        reclassified.push({ entryId: Number(entry.id), amount: wasCredit ? amount : -amount, memo: entry.memo });
      }

      // B. Put boosted quantities back.
      const [items] = await connection.query(
        `SELECT i.id, i.name, i.unit, i.quantity, i.maximum_stock, i.unit_cost,
                COALESCE((SELECT SUM(m.quantity_change) FROM inventory_movements m
                           WHERE m.inventory_item_id = i.id AND m.created_at > ?), 0) AS since_boost
           FROM inventory_items i
          ORDER BY i.id
          FOR UPDATE`,
        [boostCutoff],
      );
      const restored = [];
      const flooredAtZero = [];
      const skipped = [];
      for (const item of items) {
        const saved = backupById.get(Number(item.id));
        if (!saved) {
          skipped.push({ id: item.id, name: item.name, why: "not in the backup (added after Dec 3)" });
          continue;
        }
        const currentQty = Number(item.quantity);
        const currentMax = item.maximum_stock == null ? null : Number(item.maximum_stock);
        const boostedMax = saved.maximumStock == null ? null : saved.maximumStock * BOOST_FACTOR;
        if (boostedMax == null || currentMax == null || Math.abs(currentMax - boostedMax) > 1e-6) {
          skipped.push({ id: item.id, name: item.name, why: `maximum stock is ${currentMax}, not ${boostedMax}; not boosted or already changed` });
          continue;
        }
        // Two independent ways to get "change since the boost" must agree, or we stop.
        const fromMax = currentQty - boostedMax;
        const fromLog = Number(item.since_boost);
        if (Math.abs(fromMax - fromLog) > 1e-6) {
          throw new Error(`${item.name} (#${item.id}): change since boost is ${fromMax} by the numbers but ${fromLog} in the movement log. Stopping without changes.`);
        }
        let realQty = Math.round((saved.quantity + fromLog) * 1e6) / 1e6;
        if (realQty < 0) {
          flooredAtZero.push({ id: item.id, name: item.name, wouldBe: realQty, unit: item.unit });
          realQty = 0;
        }
        const change = Math.round((realQty - currentQty) * 1e6) / 1e6;
        await connection.query(
          "UPDATE inventory_items SET quantity = ?, maximum_stock = ? WHERE id = ?",
          [realQty, saved.maximumStock, item.id],
        );
        if (change !== 0) {
          await connection.query(
            `INSERT INTO inventory_movements (
               inventory_item_id, user_id, movement_type, quantity_change, note,
               item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit,
               unit_cost_before, unit_cost_after
             ) VALUES (?, ?, 'adjustment', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              item.id, actorId, change, "Restore real stock after the Dec 3 test boost (books repair)",
              item.name, adminUser.display_name || "Admin", currentQty, realQty, item.unit,
              item.unit_cost, item.unit_cost,
            ],
          );
        }
        restored.push({ id: item.id, name: item.name, from: currentQty, to: realQty, unit: item.unit });
      }

      // C. Book the stock the store really has.
      const ledgerNow = await ledger1050(connection);
      const liveNow = await liveStockValue(connection);
      const openingGap = round2(liveNow - ledgerNow);
      if (Math.abs(openingGap) >= 0.01) {
        // Opening stock belongs at the start of the books, so the stock value is right on every day
        // (dated at the first journal entry ever posted).
        const [[firstEntry]] = await connection.query("SELECT MIN(entry_date) AS first_date FROM journal_entries");
        const amount = round2(Math.abs(openingGap));
        await postBalancedEntry(connection, {
          entryType: "opening_balance",
          memo: `Opening stock never booked: align 1050 with the Inventory page (₱${liveNow.toFixed(2)})`,
          idempotencyKey: OPENING_KEY,
          entryDate: firstEntry?.first_date || null,
          createdBy: actorId,
          lines: openingGap > 0
            ? [
                { accountCode: "1050", debit: amount, credit: 0, lineMemo: "Opening stock" },
                { accountCode: "3010", debit: 0, credit: amount, lineMemo: "Stock supplied by owner" },
              ]
            : [
                { accountCode: "3010", debit: amount, credit: 0, lineMemo: "Opening stock correction" },
                { accountCode: "1050", debit: 0, credit: amount, lineMemo: "Opening stock correction" },
              ],
        });
      }
      // A second run cannot restore twice: restored items have their original maximum stock
      // again, so the 10x check above skips them.

      const after = {
        ledger1050: await ledger1050(connection),
        liveStockValue: await liveStockValue(connection),
        net6031: await accountNet(connection, "6031"),
        net3010: await accountNet(connection, "3010"),
      };

      const report = {
        mode: applyMode ? "applied" : "dry-run (rolled back, nothing saved)",
        boostCutoff,
        before,
        after,
        reclassified6031: { count: reclassified.length, total: round2(reclassified.reduce((sum, row) => sum + row.amount, 0)), entries: reclassified },
        quantities: { restored: restored.length, skipped, flooredAtZero },
        openingStockBooked: openingGap,
        booksMatchInventory: Math.abs(after.ledger1050 - after.liveStockValue) < 0.01,
        restoredDetail: restored,
      };

      if (applyMode) await connection.commit();
      else await connection.rollback();
      console.log(JSON.stringify(report, null, 2));
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  }
} finally {
  connection.release();
  await pool.end();
}
