import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { postBalancedEntry } from "../api/src/utils/ledgerService.js";
import { findLedgerBalanceMismatches, refreshLedgerBalanceCache } from "../api/src/utils/ledgerBalanceCache.js";
import { createCleanupTracker, makeUniqueTag } from "./helpers/testServer.js";

// Migration 057: view_account_balances = ledger_balance_cache (folded lines) + lines posted since the
// fold. Whatever has or has not been folded, the view must equal a full SUM over the raw ledger.
describe("Ledger balance cache (migration 057)", () => {
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("LedgerCache");
  let admin;

  before(async () => {
    admin = await tracker.createUser({ role: "admin" });
  });

  after(async () => {
    try {
      await tracker.cleanup(); // deletes this suite's journal lines: the delete trigger must keep the cache exact
      assert.deepEqual(await findLedgerBalanceMismatches(pool), [], "cache must stay exact after cleanup deletes folded lines");
    } finally {
      await pool.end();
    }
  });

  async function post(amount, memo = tag) {
    const result = await postBalancedEntry(pool, {
      entryType: "adjustment",
      memo,
      createdBy: admin.id,
      lines: [
        { accountCode: "1010", debit: amount, credit: 0, lineMemo: memo },
        { accountCode: "4010", debit: 0, credit: amount, lineMemo: memo },
      ],
    });
    const [lines] = await pool.execute("SELECT id, account_id FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY id", [result.entryId]);
    return { entryId: result.entryId, lineIds: lines.map((row) => Number(row.id)), lines };
  }

  const foldedThrough = async () => Number((await pool.execute("SELECT folded_through_line_id FROM ledger_balance_cache_state WHERE id = 1"))[0][0].folded_through_line_id);

  it("matches the raw ledger before a fold, after it, and with new lines on top", async () => {
    const first = await post(12.34);
    const second = await post(56.78);
    assert.deepEqual(await findLedgerBalanceMismatches(pool), []);

    const result = await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 });
    assert.ok(result.folded >= 4, `expected this suite's 4 lines to be folded, folded ${result.folded}`);
    assert.ok((await foldedThrough()) >= Math.max(...first.lineIds, ...second.lineIds));
    assert.deepEqual(await findLedgerBalanceMismatches(pool), []);

    await post(9.99); // not folded yet: the view must add it from the ledger itself
    assert.deepEqual(await findLedgerBalanceMismatches(pool), []);
    assert.equal((await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 })).folded >= 2, true);
    assert.deepEqual((await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 })).folded, 0, "nothing new, nothing folded");
  });

  it("leaves lines newer than the margin for a later fold", async () => {
    await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 });
    const fresh = await post(3.21);
    await refreshLedgerBalanceCache({ db: pool, marginSeconds: 3600 });
    assert.ok(Math.min(...fresh.lineIds) > (await foldedThrough()), "a just-posted line must not be folded yet");
    assert.deepEqual(await findLedgerBalanceMismatches(pool), []);
  });

  it("stays exact when a folded line is edited, moved to another account, or deleted", async () => {
    const entry = await post(11.11);
    await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 });
    assert.ok((await foldedThrough()) >= Math.max(...entry.lineIds));

    await pool.execute("UPDATE journal_entry_lines SET debit = 22.22 WHERE id = ?", [entry.lineIds[0]]);
    assert.deepEqual(await findLedgerBalanceMismatches(pool), [], "after an amount edit");

    const [[discountAccount]] = await pool.execute("SELECT id FROM chart_of_accounts WHERE account_code = '4020' LIMIT 1");
    await pool.execute("UPDATE journal_entry_lines SET account_id = ? WHERE id = ?", [discountAccount.id, entry.lineIds[1]]);
    assert.deepEqual(await findLedgerBalanceMismatches(pool), [], "after moving a line to another account");

    await pool.execute("DELETE FROM journal_entry_lines WHERE journal_entry_id = ?", [entry.entryId]);
    assert.deepEqual(await findLedgerBalanceMismatches(pool), [], "after deleting folded lines");
  });

  it("reads only the unfolded lines, by primary key, once a fold has run", async () => {
    await refreshLedgerBalanceCache({ db: pool, marginSeconds: 0 });
    const [plan] = await pool.query("EXPLAIN SELECT * FROM view_account_balances");
    const ledgerRead = plan.find((row) => row.table === "jel");
    assert.ok(ledgerRead, "the view must still read the unfolded ledger lines");
    assert.equal(ledgerRead.type, "range");
    assert.equal(ledgerRead.key, "PRIMARY");
  });
});
