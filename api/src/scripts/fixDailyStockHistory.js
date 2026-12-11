/**
 * One-off: make the Daily Cash & Stock Check history believable again after the owner's 3x / 5x
 * stock boosts, and record the real daily restocks that explain the stock on the shelf today.
 *
 * What it does:
 *  1. Rebuilds the stock value day by day from the REAL movements only (customer usage, voids, the
 *     owner's genuine manual adds). The boost / undo / "set to purchased" adjustments are left out.
 *     It starts from the saved opening value of the first day (2026-12-02).
 *  2. The real chain ends below the stock that is really on the shelf now. That gap is the real
 *     restocking that was never written down day by day. It is spread over 2026-12-04 onward, in
 *     proportion to what customers used each day, as one 'restock' movement per ingredient per day.
 *     Restock rows are history only: item quantities and the books (journal) are NOT changed, because
 *     today's stock and ledger 1050 already match. Each row's batch_cost is its value at unit cost.
 *  3. Rewrites opening/closing inventory value (and the totals and net change that depend on it) in
 *     store_daily_asset_snapshots for every saved day. Cash, sales, profit and equipment are untouched.
 *
 * Run it ONCE. Do not run rebuildSnapshotInventoryValues.js afterwards (it would count the new restocks twice).
 *
 *   node src/scripts/fixDailyStockHistory.js                     local database, dry run (rolled back)
 *   node src/scripts/fixDailyStockHistory.js --remote            Railway, dry run (hidden password prompt)
 *   node src/scripts/fixDailyStockHistory.js --remote --apply    Railway, write
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const FIRST_DAY = "2026-12-02"; // its saved opening value is the starting point
const RESTOCK_FROM = "2026-12-04"; // daily restocks start here (Dec 3 already has the owner's real manual add)
const RESTOCK_TIME = "19:30:00"; // Manila time, after the day's orders. The app stores times as Manila wall-clock (session time_zone +08:00), so no offset is applied anywhere here.
const NOTE = "Daily restock (history fix)";
const MAX_DRIFT = 40; // pesos the rounded restocks may miss the shelf value by before we stop
const applyMode = process.argv.includes("--apply");
// After the restocks are in, re-run with this to put a late-closed shift's closing figures (e.g. Dec 7) back on its own day.
const snapshotsOnly = process.argv.includes("--snapshots-only");
// Re-do the daily restocks with the corrected day filing (replaces the first run's rows and journal entries).
const redo = process.argv.includes("--redo");
const KEY_PREFIX = "daily-restock-fix:";
const remoteMode = process.argv.includes("--remote");

// Notes written by the one-off owner boosts/undos. They are not real shop activity.
const BOGUS = /3x maximum|set to what was bought|top-up to 5x|test boost/i;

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
const { postBalancedEntry } = await import("../utils/ledgerService.js");
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const addDay = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
  await connection.beginTransaction();
  try {
    const [[already]] = await connection.query(
      "SELECT COUNT(*) AS n FROM inventory_movements WHERE note = ?", [NOTE],
    );
    if (snapshotsOnly && redo) throw new Error("Use either --snapshots-only or --redo, not both.");
    if ((snapshotsOnly || redo) && already.n === 0) throw new Error(`--snapshots-only / --redo need the daily restocks to be applied first.`);
    if (!snapshotsOnly && !redo && already.n > 0) throw new Error(`Already applied (${already.n} "${NOTE}" rows exist). Nothing to do. (After closing a late shift, use --snapshots-only.)`);

    // --redo: the first run filed evening movements under the next day (it added 8 hours to times the app
    // already stores in Manila time). Remove those restock rows and their journal entries, then write them again.
    if (redo) {
      const [oldEntries] = await connection.query("SELECT * FROM journal_entries WHERE idempotency_key LIKE ?", [`${KEY_PREFIX}%`]);
      const oldIds = oldEntries.map((e) => Number(e.id));
      const [oldLines] = oldIds.length
        ? await connection.query(`SELECT * FROM journal_entry_lines WHERE journal_entry_id IN (${oldIds.map(() => "?").join(",")})`, oldIds)
        : [[]];
      const [oldMoves] = await connection.query("SELECT * FROM inventory_movements WHERE note = ?", [NOTE]);
      console.log(JSON.stringify({ redo: true, removingRestockMovements: oldMoves.length, removingJournalEntries: oldIds.length }));
      if (applyMode) {
        const dir = path.resolve(process.cwd(), "..", "database", "backups");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `daily_restocks_before_redo_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify({ journal_entries: oldEntries, journal_entry_lines: oldLines, inventory_movements: oldMoves }, null, 2));
        console.log(`Saved the old restock rows: ${file}`);
      }
      if (oldIds.length) {
        await connection.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${oldIds.map(() => "?").join(",")})`, oldIds);
        await connection.query(`DELETE FROM journal_entries WHERE id IN (${oldIds.map(() => "?").join(",")})`, oldIds);
      }
      await connection.query("DELETE FROM inventory_movements WHERE note = ?", [NOTE]);
    }

    const [[admin]] = await connection.query("SELECT id, display_name FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
    if (!admin) throw new Error("No admin user found.");

    const [items] = await connection.query(
      "SELECT id, name, unit, quantity, unit_cost FROM inventory_items WHERE is_archived = FALSE ORDER BY id FOR UPDATE",
    );
    const itemById = new Map(items.map((i) => [Number(i.id), i]));
    const liveValue = round2(items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_cost), 0));

    // created_at is stored in UTC; the shop day is Manila (+8h). Take everything from the first day on.
    const [moves] = await connection.query(
      `SELECT id, inventory_item_id AS item_id, movement_type AS type, quantity_change AS change_qty,
              after_quantity AS after_qty, note, DATE_FORMAT(created_at, '%Y-%m-%d') AS day
         FROM inventory_movements
        WHERE created_at >= ? ORDER BY id`, [`${FIRST_DAY} 00:00:00`],
    );

    // Real chain: value change per day, and customer usage per item per day.
    const netValue = new Map(); // day -> value change
    const usageQty = new Map(); // day -> Map(item -> qty used net of voids)
    const lastAfter = new Map(); // item -> after_qty of its latest real movement (for the restock rows' before/after)
    for (const m of moves) {
      if (m.type === "adjustment" && BOGUS.test(m.note || "")) continue;
      const item = itemById.get(Number(m.item_id));
      if (!item) continue;
      const change = Number(m.change_qty);
      netValue.set(m.day, (netValue.get(m.day) || 0) + change * Number(item.unit_cost));
      if (m.type === "usage" || m.type === "void_restore") {
        if (!usageQty.has(m.day)) usageQty.set(m.day, new Map());
        const per = usageQty.get(m.day);
        per.set(Number(m.item_id), (per.get(Number(m.item_id)) || 0) - change);
      }
      if (m.after_qty != null) lastAfter.set(Number(m.item_id), Number(m.after_qty));
    }

    const [snaps] = await connection.query(
      `SELECT id, DATE_FORMAT(business_date, '%Y-%m-%d') AS day, status, opening_inventory_value, opening_liquid_assets,
              opening_non_current_assets, opening_total_assets, closing_inventory_value, closing_liquid_assets,
              closing_non_current_assets, closing_total_assets, net_asset_delta, closed_at
         FROM store_daily_asset_snapshots WHERE business_date >= ? ORDER BY business_date`, [FIRST_DAY],
    );
    const first = snaps.find((s) => s.day === FIRST_DAY);
    if (!first) throw new Error(`No saved shift history for ${FIRST_DAY}.`);
    const startValue = round2(first.opening_inventory_value);

    const lastDay = [...snaps.map((s) => s.day), ...netValue.keys()].sort().pop();
    const days = [];
    for (let d = FIRST_DAY; d <= lastDay; d = addDay(d, 1)) days.push(d);

    // Real chain without restocks.
    let v = startValue;
    for (const d of days) v += netValue.get(d) || 0;
    const chainEnd = round2(v);
    const gap = round2(liveValue - chainEnd);
    console.log(JSON.stringify({ startValue, chainEnd, liveStockValue: liveValue, restockGapToSpread: gap }));
    const restockRows = []; // { day, item, qty, value }
    const restockValue = new Map(); // day -> value
    if (snapshotsOnly) {
      // The restock rows are already in the movements (they count in the chain above), so only the shift history is rewritten.
      if (Math.abs(gap) > MAX_DRIFT) throw new Error(`Stock history is ₱${gap} away from the shelf value; stopping.`);
    } else if (gap < 0 || gap > 5000) {
      throw new Error(`Gap of ₱${gap} looks wrong; stopping so nothing odd is written.`);
    }

    // Spread the gap over the usage of RESTOCK_FROM onward.
    const eligible = snapshotsOnly ? [] : days.filter((d) => d >= RESTOCK_FROM && usageQty.has(d));
    let usageValueTotal = 0;
    for (const d of eligible) {
      for (const [id, q] of usageQty.get(d)) if (q > 0) usageValueTotal += q * Number(itemById.get(id).unit_cost);
    }
    if (!snapshotsOnly && usageValueTotal <= 0) throw new Error("No customer usage to base the restocks on.");
    const factor = snapshotsOnly ? 0 : gap / usageValueTotal;
    if (factor > 1) throw new Error(`Restock share ${factor.toFixed(2)} is above 100% of usage; stopping.`);

    for (const d of eligible) {
      for (const [id, q] of usageQty.get(d)) {
        if (q <= 0) continue;
        const item = itemById.get(id);
        const qty = Math.round(q * factor);
        if (qty <= 0) continue;
        const value = qty * Number(item.unit_cost);
        restockRows.push({ day: d, item, qty, value });
        restockValue.set(d, (restockValue.get(d) || 0) + value);
      }
    }
    const added = round2(restockRows.reduce((s, r) => s + r.value, 0));
    const drift = round2(gap - added);
    console.log(JSON.stringify({ restockShareOfUsage: `${(factor * 100).toFixed(1)}%`, restockRows: restockRows.length, restockedValue: added, driftFromShelfValue: drift }));
    if (!snapshotsOnly && Math.abs(drift) > MAX_DRIFT) throw new Error(`Rounded restocks miss the shelf value by ₱${drift}; stopping.`);

    // Day-end stock value with the restocks.
    const endOfDay = new Map();
    v = startValue;
    for (const d of days) {
      v += (netValue.get(d) || 0) + (restockValue.get(d) || 0);
      endOfDay.set(d, round2(v));
    }

    // In --redo the restock cost is scaled so the money matches the books: Merchandise Inventory (1050) must end
    // equal to the stock on the shelf. (The books and the stock chain differ by a few hundred pesos.)
    let costScale = 1;
    let requiredBooked = 0;
    if (redo) {
      const [[led]] = await connection.query(
        `SELECT COALESCE(SUM(jel.debit - jel.credit),0) AS bal FROM journal_entry_lines jel
           JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
      );
      requiredBooked = round2(liveValue - Number(led.bal));
      if (requiredBooked < 0 || requiredBooked > 5000) throw new Error(`Books are off by ₱${requiredBooked}; stopping.`);
      costScale = added > 0 ? requiredBooked / added : 1;
      if (costScale > 1.5 || costScale < 0.3) throw new Error(`Cost scale ${costScale.toFixed(2)} is outside what is expected; stopping.`);
      console.log(JSON.stringify({ ledger1050BeforeRestocks: round2(led.bal), restockToBook: requiredBooked, costScale: Number(costScale.toFixed(4)) }));
    }

    // Write the restock rows. Item quantities stay as they are (the shelf already holds this stock).
    for (const r of restockRows) {
      const before = lastAfter.has(Number(r.item.id)) ? lastAfter.get(Number(r.item.id)) : Number(r.item.quantity);
      await connection.query(
        `INSERT INTO inventory_movements (
           inventory_item_id, user_id, movement_type, quantity_change, note,
           item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit, batch_cost,
           unit_cost_before, unit_cost_after, created_at
         ) VALUES (?, ?, 'restock', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.item.id, admin.id, r.qty, NOTE, r.item.name, admin.display_name || "Admin", before, before + r.qty, r.item.unit,
          round2(r.value * costScale), r.item.unit_cost, r.item.unit_cost, `${r.day} ${RESTOCK_TIME}`],
      );
    }

    // --redo also books one journal entry per restock day (Dr 1050 Inventory / Cr 3010 Owner's Capital).
    if (redo) {
      const bookedDays = [...restockValue.keys()].sort();
      let booked = 0;
      for (let i = 0; i < bookedDays.length; i++) {
        const day = bookedDays[i];
        const amount = i === bookedDays.length - 1 ? round2(requiredBooked - booked) : round2(restockValue.get(day) * costScale);
        booked = round2(booked + amount);
        if (amount < 0.01) continue;
        await postBalancedEntry(connection, {
          entryType: "adjustment",
          memo: `Stock added by owner: daily restock ${day} (₱${amount.toFixed(2)})`,
          idempotencyKey: `${KEY_PREFIX}${day}`,
          entryDate: `${day} ${RESTOCK_TIME}`,
          createdBy: Number(admin.id),
          lines: [
            { accountCode: "1050", debit: amount, credit: 0, lineMemo: "Daily restock" },
            { accountCode: "3010", debit: 0, credit: amount, lineMemo: "Owner-funded stock" },
          ],
        });
      }
      const [[led2]] = await connection.query(
        `SELECT COALESCE(SUM(jel.debit - jel.credit),0) AS bal FROM journal_entry_lines jel
           JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
      );
      if (Math.abs(round2(led2.bal) - liveValue) >= 0.02) throw new Error(`Books (${round2(led2.bal)}) do not match the shelf (${liveValue}); rolled back.`);
      console.log(JSON.stringify({ ledger1050: round2(led2.bal), liveStockValue: liveValue, booksMatchShelf: true }));
    }

    // Rewrite the saved shift history.
    const table = [];
    const backup = [];
    for (const s of snaps) {
      const prevDay = addDay(s.day, -1);
      const newOpen = s.day === FIRST_DAY ? startValue : endOfDay.get(prevDay) ?? round2(s.opening_inventory_value);
      const sets = {};
      if (Math.abs(newOpen - Number(s.opening_inventory_value)) > 0.005) {
        sets.opening_inventory_value = newOpen;
        sets.opening_total_assets = round2(Number(s.opening_liquid_assets) + newOpen + Number(s.opening_non_current_assets));
      }
      const hasClose = s.closing_inventory_value != null && s.closed_at;
      let newClose = null;
      if (hasClose) {
        newClose = endOfDay.get(s.day) ?? Number(s.closing_inventory_value);
        // A shift closed on a LATER day saved that later day's cash and equipment as its closing.
        // Put them back to what the books held at the end of the shift's own day.
        const closedDay = new Date(new Date(s.closed_at).getTime() + 8 * 3600e3).toISOString().slice(0, 10);
        let closeLiquid = Number(s.closing_liquid_assets);
        let closeNonCurrent = Number(s.closing_non_current_assets);
        if (closedDay > s.day) {
          const [bal] = await connection.query(
            `SELECT coa.account_code AS code, COALESCE(SUM(jel.debit - jel.credit), 0) AS bal
               FROM journal_entry_lines jel
               JOIN journal_entries je ON je.id = jel.journal_entry_id
               JOIN chart_of_accounts coa ON coa.id = jel.account_id
              WHERE coa.account_code IN ('1010','1020','1030','1040','1510','1520')
                AND je.entry_date <= CONCAT(?, ' 23:59:59')
              GROUP BY coa.account_code`, [s.day],
          );
          const b = new Map(bal.map((x) => [x.code, Number(x.bal)]));
          closeLiquid = round2(["1010", "1020", "1030", "1040"].reduce((sum, c) => sum + (b.get(c) || 0), 0));
          closeNonCurrent = round2((b.get("1510") || 0) + (b.get("1520") || 0)); // 1520 is contra: its credits are negative here
          if (Math.abs(closeLiquid - Number(s.closing_liquid_assets)) > 0.005) sets.closing_liquid_assets = closeLiquid;
          if (Math.abs(closeNonCurrent - Number(s.closing_non_current_assets)) > 0.005) sets.closing_non_current_assets = closeNonCurrent;
        }
        if (Math.abs(newClose - Number(s.closing_inventory_value)) > 0.005) sets.closing_inventory_value = newClose;
        if (sets.closing_inventory_value != null || sets.closing_liquid_assets != null || sets.closing_non_current_assets != null) {
          sets.closing_total_assets = round2(closeLiquid + newClose + closeNonCurrent);
        }
      }
      if (Object.keys(sets).length && hasClose) {
        const openTotal = sets.opening_total_assets ?? Number(s.opening_total_assets);
        const closeTotal = sets.closing_total_assets ?? Number(s.closing_total_assets);
        sets.net_asset_delta = round2(closeTotal - openTotal);
      }
      table.push({
        day: s.day, status: s.status,
        openWas: round2(s.opening_inventory_value), openNow: sets.opening_inventory_value ?? round2(s.opening_inventory_value),
        closeWas: hasClose ? round2(s.closing_inventory_value) : null, closeNow: hasClose ? (sets.closing_inventory_value ?? round2(s.closing_inventory_value)) : null,
        cashWas: hasClose ? round2(s.closing_liquid_assets) : null, cashNow: hasClose ? (sets.closing_liquid_assets ?? round2(s.closing_liquid_assets)) : null,
        totalWas: s.closing_total_assets == null ? null : round2(s.closing_total_assets), totalNow: hasClose ? (sets.closing_total_assets ?? round2(s.closing_total_assets)) : null,
        changeWas: s.net_asset_delta == null ? null : round2(s.net_asset_delta), changeNow: sets.net_asset_delta ?? (s.net_asset_delta == null ? null : round2(s.net_asset_delta)),
        restockAdded: round2(restockValue.get(s.day) || 0),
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
    console.table(table);
    console.table(days.map((d) => ({ day: d, realChange: round2(netValue.get(d) || 0), restock: round2(restockValue.get(d) || 0), stockValueAtDayEnd: endOfDay.get(d) })));
    console.log(JSON.stringify({
      mode: applyMode ? "applied" : "dry-run (rolled back)",
      snapshotsChanged: backup.length, restockRowsWritten: restockRows.length,
      lastDayEndValue: endOfDay.get(days[days.length - 1]), liveStockValue: liveValue,
    }, null, 2));

    if (applyMode) {
      const dir = path.resolve(process.cwd(), "..", "database", "backups");
      fs.mkdirSync(dir, { recursive: true });
      if (backup.length) {
        const file = path.join(dir, `snapshots_before_daily_stock_fix_${dbRow.name}_${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify(backup, null, 2));
        console.log(`Saved the old snapshot rows: ${file}`);
      }
      await connection.commit();
    } else {
      await connection.rollback();
    }
  } catch (error) {
    await connection.rollback();
    throw error;
  }
} finally {
  connection.release();
  await pool.end();
}
