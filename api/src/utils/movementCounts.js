import pool from "../database.js";
import { salesFactsEnabled } from "../services/salesFactsService.js";

// Stock movements per Manila day and user (migration 058), for the staff report's "inventory
// actions": the report adds the folded counts for its days to a live count of the movements past
// the fold point, instead of counting every movement. Checkout writes one movement per ingredient,
// so the table grows with every sale.
//
// Built like the ledger cache (ledgerBalanceCache.js): the API's one-minute monitor folds movements
// in id order, only up to a movement created more than FOLD_MARGIN_SECONDS ago. One difference:
// movements can be updated (a reversal sets reversed_by_movement_id), so the fold's locking read
// uses NOWAIT. If any movement in the range is locked, the fold gives up at once and retries on the
// next run; it never waits, so it can never take part in a deadlock.
export const MOVEMENT_FOLD_MARGIN_SECONDS = 60;
const CHUNK_MOVEMENT_IDS = 20_000;
const MAX_CHUNKS_PER_REFRESH = 50;
const ER_NO_SUCH_TABLE = 1146;
const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_LOCK_NOWAIT = 3572; // a NOWAIT locking read hit a locked row

/**
 * Fold finished movements into inventory_movement_day_counts. Returns { folded, foldedThrough },
 * { skipped: "busy" } when a movement in the range is locked right now, or { skipped:
 * "not-migrated" } before migration 058.
 */
export async function refreshMovementCounts({ db = pool, marginSeconds = MOVEMENT_FOLD_MARGIN_SECONDS } = {}) {
  if (!salesFactsEnabled()) return { skipped: "disabled", folded: 0, foldedThrough: null };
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
    const errno = Number(error?.errno);
    if (errno === ER_NO_SUCH_TABLE) return { skipped: "not-migrated", folded, foldedThrough };
    if (errno === ER_LOCK_WAIT_TIMEOUT || errno === ER_LOCK_NOWAIT) return { skipped: "busy", folded, foldedThrough };
    throw error;
  }
  return { folded, foldedThrough };
}

async function foldOneChunk(db, marginSeconds) {
  const connection = await db.getConnection();
  let txOpen = false;
  try {
    // READ COMMITTED: the locking read below locks only the rows it reads (no gap locks), so new
    // movements are never blocked by it.
    await connection.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await connection.beginTransaction();
    txOpen = true;
    await connection.query("INSERT IGNORE INTO inventory_movement_counts_state (id, folded_through_id) VALUES (1, 0)");
    const [[state]] = await connection.query(
      "SELECT folded_through_id FROM inventory_movement_counts_state WHERE id = 1 FOR UPDATE",
    );
    const from = Number(state.folded_through_id);
    const [[bound]] = await connection.query(
      "SELECT MAX(id) AS upto FROM inventory_movements WHERE id > ? AND created_at <= NOW() - INTERVAL ? SECOND",
      [from, Math.max(0, Number(marginSeconds) || 0)],
    );
    const upto = Number(bound?.upto || 0);
    if (!(upto > from)) {
      await connection.commit();
      txOpen = false;
      return { folded: 0, foldedThrough: from, more: false };
    }
    const chunkEnd = Math.min(upto, from + CHUNK_MOVEMENT_IDS);

    const [counts] = await connection.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS business_date, COALESCE(user_id, 0) AS user_key, COUNT(*) AS n
         FROM inventory_movements
        WHERE id > ? AND id <= ?
        GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d'), COALESCE(user_id, 0)
        FOR UPDATE NOWAIT`,
      [from, chunkEnd],
    );
    if (counts.length) {
      await connection.query(
        `INSERT INTO inventory_movement_day_counts (business_date, user_key, movement_count) VALUES ?
         ON DUPLICATE KEY UPDATE movement_count = movement_count + VALUES(movement_count)`,
        [counts.map((row) => [row.business_date, row.user_key, row.n])],
      );
    }
    await connection.query(
      "UPDATE inventory_movement_counts_state SET folded_through_id = ?, refreshed_at = CURRENT_TIMESTAMP WHERE id = 1",
      [chunkEnd],
    );
    await connection.commit();
    txOpen = false;
    const folded = counts.reduce((total, row) => total + Number(row.n), 0);
    return { folded, foldedThrough: chunkEnd, more: chunkEnd < upto };
  } catch (error) {
    if (txOpen) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Movements per user in [start, end] (Manila day bounds 'YYYY-MM-DD 00:00:00' / '... 23:59:59',
 * or both null for all time), as rows { user_id, inventory_actions_count }. One statement, so the
 * folded counts and the movements past the fold point come from the same snapshot.
 * useCounts: false (or SALES_FACTS=off) runs the plain count over inventory_movements (the live twin).
 */
export async function countMovementsByUser({ start = null, end = null } = {}, { db = pool, useCounts = true } = {}) {
  const ranged = Boolean(start && end);
  if (useCounts && salesFactsEnabled()) {
    try {
      const [rows] = await db.query(
        `SELECT x.user_id, SUM(x.n) AS inventory_actions_count
           FROM (
             SELECT NULLIF(c.user_key, 0) AS user_id, SUM(c.movement_count) AS n
               FROM inventory_movement_day_counts c
              ${ranged ? "WHERE c.business_date BETWEEN ? AND ?" : ""}
              GROUP BY c.user_key
             UNION ALL
             SELECT m.user_id, COUNT(*) AS n
               FROM inventory_movements m
              WHERE m.id > COALESCE((SELECT folded_through_id FROM inventory_movement_counts_state WHERE id = 1), 0)
                ${ranged ? "AND m.created_at BETWEEN ? AND ?" : ""}
              GROUP BY m.user_id
           ) x
          GROUP BY x.user_id
         HAVING SUM(x.n) <> 0`,
        ranged ? [start.slice(0, 10), end.slice(0, 10), start, end] : [],
      );
      return rows;
    } catch (error) {
      if (Number(error?.errno) !== ER_NO_SUCH_TABLE) throw error;
    }
  }
  const [rows] = await db.query(
    `SELECT m.user_id, COUNT(*) AS inventory_actions_count
       FROM inventory_movements m
       ${ranged ? "WHERE m.created_at BETWEEN ? AND ?" : ""}
      GROUP BY m.user_id`,
    ranged ? [start, end] : [],
  );
  return rows;
}
