import pool from "../database.js";

// Folds finished journal lines into ledger_balance_cache (migration 057), so view_account_balances
// reads ~52 cache rows plus the lines posted since the last fold instead of the whole ledger.
// The API's background monitor calls refreshLedgerBalanceCache() about once a minute.
//
// Safety:
// - Postings never touch the cache, so nothing on the write path can block or deadlock on it.
// - Only lines whose entry was created more than FOLD_MARGIN_SECONDS ago move the fold point, so a
//   line id that was handed out but is not written yet is never skipped.
// - The fold reads its lines with a locking read: a transaction still writing lines in the range
//   makes the fold wait for it, so an uncommitted line is never skipped either.
// - Each chunk is its own short transaction, so even the first fold of a long history only holds
//   its locks briefly.
export const FOLD_MARGIN_SECONDS = 60;
const CHUNK_LINE_IDS = 20_000;
const MAX_CHUNKS_PER_REFRESH = 50;
const ER_NO_SUCH_TABLE = 1146;

/**
 * Fold finished lines into the cache. Returns { folded, foldedThrough } (lines added this call and
 * the new fold point), or { skipped: true } when migration 057 has not been applied yet.
 */
export async function refreshLedgerBalanceCache({ db = pool, marginSeconds = FOLD_MARGIN_SECONDS } = {}) {
  let folded = 0;
  let foldedThrough = null;
  try {
    for (let chunk = 0; chunk < MAX_CHUNKS_PER_REFRESH; chunk += 1) {
      const step = await foldOneChunk(db, marginSeconds);
      foldedThrough = step.foldedThrough;
      folded += step.folded;
      if (!step.more) break;
    }
  } catch (error) {
    if (Number(error?.errno) === ER_NO_SUCH_TABLE) return { skipped: true, folded: 0, foldedThrough: null };
    throw error;
  }
  return { folded, foldedThrough };
}

async function foldOneChunk(db, marginSeconds) {
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    await connection.beginTransaction();
    txOpen = true;
    await connection.execute("INSERT IGNORE INTO ledger_balance_cache_state (id, folded_through_line_id) VALUES (1, 0)");
    const [[state]] = await connection.execute(
      "SELECT folded_through_line_id FROM ledger_balance_cache_state WHERE id = 1 FOR UPDATE",
    );
    const from = Number(state.folded_through_line_id);

    const [[bound]] = await connection.execute(
      `SELECT MAX(jel.id) AS upto
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.id > ? AND je.created_at <= NOW() - INTERVAL ? SECOND`,
      [from, Math.max(0, Number(marginSeconds) || 0)],
    );
    const upto = Number(bound?.upto || 0);
    if (!(upto > from)) {
      await connection.commit();
      txOpen = false;
      return { folded: 0, foldedThrough: from, more: false };
    }
    const chunkEnd = Math.min(upto, from + CHUNK_LINE_IDS);

    // DECIMAL sums stay strings end to end, so nothing is rounded through a float.
    const [sums] = await connection.execute(
      `SELECT account_id, SUM(debit) AS debit, SUM(credit) AS credit, COUNT(*) AS line_count
         FROM journal_entry_lines
        WHERE id > ? AND id <= ?
        GROUP BY account_id
        LOCK IN SHARE MODE`,
      [from, chunkEnd],
    );
    if (sums.length) {
      await connection.query(
        `INSERT INTO ledger_balance_cache (account_id, total_debit, total_credit) VALUES ?
         ON DUPLICATE KEY UPDATE
           total_debit = total_debit + VALUES(total_debit),
           total_credit = total_credit + VALUES(total_credit)`,
        [sums.map((row) => [row.account_id, row.debit, row.credit])],
      );
    }
    await connection.execute(
      "UPDATE ledger_balance_cache_state SET folded_through_line_id = ?, refreshed_at = CURRENT_TIMESTAMP WHERE id = 1",
      [chunkEnd],
    );
    await connection.commit();
    txOpen = false;
    const lines = sums.reduce((total, row) => total + Number(row.line_count), 0);
    return { folded: lines, foldedThrough: chunkEnd, more: chunkEnd < upto };
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Accounts whose balance in view_account_balances differs from a full SUM over the raw ledger.
 * Diagnostic only (O(ledger)); an empty list means the cache is exact.
 */
export async function findLedgerBalanceMismatches(db = pool) {
  const [rows] = await db.query(
    `SELECT v.account_code,
            v.total_debits AS view_debit, COALESCE(raw.debit, 0) AS ledger_debit,
            v.total_credits AS view_credit, COALESCE(raw.credit, 0) AS ledger_credit
       FROM view_account_balances v
       LEFT JOIN (
         SELECT account_id, SUM(debit) AS debit, SUM(credit) AS credit
           FROM journal_entry_lines
          GROUP BY account_id
       ) raw ON raw.account_id = v.id
      WHERE v.total_debits <> COALESCE(raw.debit, 0) OR v.total_credits <> COALESCE(raw.credit, 0)`,
  );
  return rows;
}
