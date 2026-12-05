import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { postBalancedEntry } from "../api/src/utils/ledgerService.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// Cash paid out of the drawer by someone without their own shift (the owner paying a bill while
// a cashier's shift is open) must count against the open shift. Before, it was left without a
// shift, the shift close saw a "shortage" and booked it again as cash over/short.
describe("Drawer cash recorded while another person's shift is open", () => {
  let server;
  let admin;
  let staff;
  const tracker = createCleanupTracker();
  const entryIds = new Set();

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin" });
    staff = await tracker.createUser({ role: "staff", username: makeUniqueTag("drawer_staff").toLowerCase() });
    // Only this test's shift may be open, so close any left over from earlier suites.
    await pool.execute("UPDATE cashier_sessions SET status = 'closed' WHERE status = 'open'");
  });

  after(async () => {
    try {
      if (entryIds.size) {
        const ids = [...entryIds];
        const marks = ids.map(() => "?").join(",");
        await pool.execute(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${marks})`, ids);
        await pool.execute(`DELETE FROM journal_entries WHERE id IN (${marks})`, ids);
      }
      await tracker.cleanup();
    } finally {
      try {
        if (server) await server.close();
      } finally {
        await pool.end();
      }
    }
  });

  it("an admin's drawer expense attaches to the staff shift that is open", async () => {
    const open = await server.requestJson("/api/sessions/open", {
      method: "POST",
      token: staff.token,
      body: { openingFloat: 0 },
    });
    assert.ok([200, 201].includes(open.status), open.text);
    const sessionId = Number(open.data?.id ?? open.data?.session?.id);
    assert.ok(sessionId > 0, `expected a session id in ${open.text}`);
    tracker.sessionIds.add(sessionId);

    const connection = await pool.getConnection();
    try {
      const result = await postBalancedEntry(connection, {
        entryType: "operating_expense",
        memo: makeUniqueTag("Owner paid ice from the drawer"),
        createdBy: admin.id,
        lines: [
          { accountCode: "6010", debit: 50, credit: 0 },
          { accountCode: "1010", debit: 0, credit: 50 },
        ],
      });
      entryIds.add(Number(result.entryId));
      const [[row]] = await connection.execute("SELECT session_id FROM journal_entries WHERE id = ?", [result.entryId]);
      assert.equal(Number(row.session_id), sessionId, "the expense must count against the open shift");

      // An entry that does not touch the drawer stays without a shift.
      const bank = await postBalancedEntry(connection, {
        entryType: "operating_expense",
        memo: makeUniqueTag("Paid from bank"),
        createdBy: admin.id,
        lines: [
          { accountCode: "6010", debit: 20, credit: 0 },
          { accountCode: "1030", debit: 0, credit: 20 },
        ],
      });
      entryIds.add(Number(bank.entryId));
      const [[bankRow]] = await connection.execute("SELECT session_id FROM journal_entries WHERE id = ?", [bank.entryId]);
      assert.equal(bankRow.session_id, null);
    } finally {
      connection.release();
    }
  });
});
