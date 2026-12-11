/**
 * One-off: PERMANENTLY erase the owner's stock-boost records and replace them with the real daily restocks.
 *
 * Erased (every row is saved to database/backups first):
 *   - journal entries (and their lines) for: the "top-up of N ingredients" (5x), "restock ... to 3x maximum",
 *     "undo of the 3x maximum restock", "Stock set to purchased amounts", and any "test boost" repair entry;
 *   - inventory movements whose note says: top-up to 5x, restock to 3x maximum, undo restock to 3x maximum,
 *     Stock set to what was bought, test boost.
 * Replaced with: one proper journal entry per restock day (Dr 1050 Inventory / Cr 3010 Owner's Capital, the same
 *   way owner stock adds are booked), dated that day, for the 'Daily restock (history fix)' movements that
 *   fixDailyStockHistory.js already wrote. Their batch_cost is scaled so the money matches the books exactly.
 * The totals are sized so Merchandise Inventory (1050) ends equal to the stock really on the shelf, and the
 * owner's capital (3010) total does not change.
 * Item quantities, sales, cash, profit and the shift history are NOT touched.
 *
 *   node src/scripts/eraseStockBoosts.js                     local database, dry run (rolled back)
 *   node src/scripts/eraseStockBoosts.js --remote            Railway, dry run (hidden password prompt)
 *   node src/scripts/eraseStockBoosts.js --remote --apply    Railway, ERASE + replace
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const NOTE = "Daily restock (history fix)";
const applyMode = process.argv.includes("--apply");
const remoteMode = process.argv.includes("--remote");
const KEY_PREFIX = "daily-restock-fix:";

// What marks a boost record. Journal memos and movement notes are matched with LIKE.
const MEMO_LIKES = [
  "Stock added by owner: top-up of % ingredients%",
  "Stock added by owner: restock of % to % maximum%",
  "Stock taken back: undo of the % maximum restock%",
  "Stock set to purchased amounts%",
  "%test boost%",
];
const NOTE_LIKES = [
  "%top-up to 5x%",
  "%restock to 3x maximum%",
  "%undo restock to 3x maximum%",
  "%Stock set to what was bought%",
  "%test boost%",
];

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

const orLike = (col, likes) => `(${likes.map(() => `${col} LIKE ?`).join(" OR ")})`;

const connection = await pool.getConnection();
try {
  const [[dbRow]] = await connection.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"}.`);
  await connection.beginTransaction();
  try {
    const [[done]] = await connection.query("SELECT COUNT(*) AS n FROM journal_entries WHERE idempotency_key LIKE ?", [`${KEY_PREFIX}%`]);
    if (done.n > 0) throw new Error("Already applied (daily restock entries exist). Nothing to do.");

    const [[admin]] = await connection.query("SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1");
    if (!admin) throw new Error("No admin user found.");

    // ---- What will be erased ----
    const [entries] = await connection.query(
      `SELECT id, entry_number, entry_type, entry_date, memo, idempotency_key, inventory_movement_id
         FROM journal_entries WHERE ${orLike("memo", MEMO_LIKES)} ORDER BY id`, MEMO_LIKES,
    );
    const entryIds = entries.map((e) => Number(e.id));
    let lines = [];
    if (entryIds.length) {
      [lines] = await connection.query(
        `SELECT jel.*, coa.account_code FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id
          WHERE jel.journal_entry_id IN (${entryIds.map(() => "?").join(",")})`, entryIds,
      );
    }
    const [moves] = await connection.query(
      `SELECT * FROM inventory_movements WHERE ${orLike("note", NOTE_LIKES)} ORDER BY id`, NOTE_LIKES,
    );
    const moveIds = moves.map((m) => Number(m.id));
    if (!entryIds.length && !moveIds.length) throw new Error("No boost records found. Nothing to erase.");

    // Safety: nothing outside the erase set may depend on these rows.
    if (entryIds.length) {
      const [dependents] = await connection.query(
        `SELECT id, memo FROM journal_entries WHERE reverses_entry_id IN (${entryIds.map(() => "?").join(",")})
            AND id NOT IN (${entryIds.map(() => "?").join(",")})`, [...entryIds, ...entryIds],
      );
      if (dependents.length) throw new Error(`Other entries reverse these: ${JSON.stringify(dependents.slice(0, 5))}. Stopping.`);
    }
    if (moveIds.length) {
      const [linked] = await connection.query(
        `SELECT id, memo FROM journal_entries WHERE inventory_movement_id IN (${moveIds.map(() => "?").join(",")})
            AND id NOT IN (${entryIds.length ? entryIds.map(() => "?").join(",") : "0"})`, [...moveIds, ...entryIds],
      );
      if (linked.length) throw new Error(`Other journal entries are tied to these movements: ${JSON.stringify(linked.slice(0, 5))}. Stopping.`);
    }

    const erasedInv = round2(lines.filter((l) => l.account_code === "1050").reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0));
    const erasedCap = round2(lines.filter((l) => l.account_code === "3010").reduce((s, l) => s + Number(l.credit) - Number(l.debit), 0));
    console.log("Journal entries to erase:");
    console.table(entries.map((e) => ({ id: e.id, type: e.entry_type, date: String(e.entry_date).slice(0, 24), memo: String(e.memo).slice(0, 80) })));
    console.log(JSON.stringify({ journalEntries: entryIds.length, journalLines: lines.length, movementsToErase: moveIds.length, netInventory1050Erased: erasedInv, netCapital3010Erased: erasedCap }));
    const noteCounts = {};
    for (const m of moves) noteCounts[m.note] = (noteCounts[m.note] || 0) + 1;
    console.table(Object.entries(noteCounts).map(([note, n]) => ({ note, rows: n })));

    // ---- Back up everything before any delete ----
    if (applyMode) {
      const dir = path.resolve(process.cwd(), "..", "database", "backups");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `erased_stock_boosts_${dbRow.name}_${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify({ journal_entries: entries, journal_entry_lines: lines, inventory_movements: moves }, null, 2));
      console.log(`Saved the records about to be erased: ${file}`);
    }

    // ---- Erase ----
    if (entryIds.length) {
      await connection.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${entryIds.map(() => "?").join(",")})`, entryIds);
      await connection.query(`DELETE FROM journal_entries WHERE id IN (${entryIds.map(() => "?").join(",")})`, entryIds);
    }
    if (moveIds.length) {
      await connection.query(`DELETE FROM inventory_movements WHERE id IN (${moveIds.map(() => "?").join(",")})`, moveIds);
    }

    // ---- Replace: books must end equal to the stock on the shelf ----
    const [[live]] = await connection.query("SELECT COALESCE(SUM(quantity*unit_cost),0) AS val FROM inventory_items WHERE is_archived = FALSE");
    const [[led]] = await connection.query(
      `SELECT COALESCE(SUM(jel.debit - jel.credit),0) AS bal FROM journal_entry_lines jel
         JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
    );
    const liveValue = round2(live.val);
    const required = round2(liveValue - Number(led.bal)); // stock value the books are now short of
    console.log(JSON.stringify({ liveStockValue: liveValue, ledger1050AfterErase: round2(led.bal), restockToBook: required }));
    if (required < 0 || required > 5000) throw new Error(`Books are off by ₱${required} after the erase; stopping so nothing odd is written.`);

    const [restocks] = await connection.query(
      `SELECT id, batch_cost, DATE_FORMAT(created_at, '%Y-%m-%d') AS day
         FROM inventory_movements WHERE note = ? AND movement_type = 'restock' ORDER BY id`, [NOTE],
    );
    if (!restocks.length) throw new Error(`No "${NOTE}" restock rows found. Run fixDailyStockHistory.js --apply first.`);
    const dayTotals = new Map();
    for (const r of restocks) dayTotals.set(r.day, (dayTotals.get(r.day) || 0) + Number(r.batch_cost || 0));
    const batchTotal = [...dayTotals.values()].reduce((s, v) => s + v, 0);
    if (batchTotal <= 0) throw new Error("Restock rows carry no cost.");
    const scale = required / batchTotal;
    console.log(JSON.stringify({ restockRows: restocks.length, restockCostBefore: round2(batchTotal), scaleToBooks: Number(scale.toFixed(4)) }));
    if (scale > 1.5 || scale < 0.3) throw new Error(`Scale ${scale.toFixed(2)} is outside what is expected; stopping.`);

    const days = [...dayTotals.keys()].sort();
    let booked = 0;
    const out = [];
    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      const amount = i === days.length - 1 ? round2(required - booked) : round2(dayTotals.get(day) * scale);
      booked = round2(booked + amount);
      if (amount < 0.01) continue;
      await postBalancedEntry(connection, {
        entryType: "adjustment",
        memo: `Stock added by owner: daily restock ${day} (₱${amount.toFixed(2)})`,
        idempotencyKey: `${KEY_PREFIX}${day}`,
        entryDate: `${day} 19:30:00`,
        createdBy: Number(admin.id),
        lines: [
          { accountCode: "1050", debit: amount, credit: 0, lineMemo: "Daily restock" },
          { accountCode: "3010", debit: 0, credit: amount, lineMemo: "Owner-funded stock" },
        ],
      });
      out.push({ day, booked: amount });
    }
    console.table(out);
    // Make the movement costs match the books exactly.
    await connection.query("UPDATE inventory_movements SET batch_cost = ROUND(batch_cost * ?, 2) WHERE note = ? AND movement_type = 'restock'", [scale, NOTE]);

    const [[led2]] = await connection.query(
      `SELECT COALESCE(SUM(jel.debit - jel.credit),0) AS bal FROM journal_entry_lines jel
         JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '1050'`,
    );
    const [[cap]] = await connection.query(
      `SELECT COALESCE(SUM(jel.credit - jel.debit),0) AS bal FROM journal_entry_lines jel
         JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.account_code = '3010'`,
    );
    const match = Math.abs(round2(led2.bal) - liveValue) < 0.02;
    console.log(JSON.stringify({
      mode: applyMode ? "applied" : "dry-run (rolled back)",
      erasedJournalEntries: entryIds.length, erasedMovements: moveIds.length, dailyEntriesBooked: out.length,
      ledger1050: round2(led2.bal), liveStockValue: liveValue, booksMatchShelf: match, ownersCapital3010: round2(cap.bal),
    }, null, 2));
    if (!match) throw new Error("Books do not match the shelf after the replace; rolled back.");
    if (applyMode) await connection.commit(); else await connection.rollback();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
} finally {
  connection.release();
  await pool.end();
}
