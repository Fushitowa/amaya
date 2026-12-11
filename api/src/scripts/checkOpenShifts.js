/**
 * READ-ONLY. Changes nothing. Lists every open register shift with the drawer cash the system
 * expects at close (opening float + cash sales - cash spent from the drawer), the same maths the
 * "Close shift" button uses, so you know what to count before closing.
 *
 *   node src/scripts/checkOpenShifts.js            local database
 *   node src/scripts/checkOpenShifts.js --remote   Railway (asks for the password, hidden)
 */
import "dotenv/config";
import readline from "node:readline";

const remoteMode = process.argv.includes("--remote");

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
const { computeExpectedCash, DRAWER_SPEND_FILTER_SQL } = await import("../utils/drawerCash.js");

try {
  await pool.query("SET SESSION TRANSACTION READ ONLY");
  const [[dbRow]] = await pool.query("SELECT DATABASE() AS name");
  console.log(`Connected to database "${dbRow.name}" on ${remoteMode ? process.env.DB_HOST : "local"} (read-only).`);

  const [sessions] = await pool.query(
    `SELECT cs.id, cs.user_id, u.display_name AS opened_by, cs.opening_float,
            DATE_FORMAT(cs.opened_at, '%Y-%m-%d %H:%i:%s') AS opened_manila
       FROM cashier_sessions cs LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.status = 'open' ORDER BY cs.id`,
  );
  const rows = [];
  for (const s of sessions) {
    const [[cash]] = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' AND payment_method = 'Cash' THEN total ELSE 0 END), 0) AS cash_sales,
              COUNT(*) AS orders
         FROM orders WHERE session_id = ?`, [s.id],
    );
    const [[spend]] = await pool.query(
      `SELECT COALESCE(SUM(jel.credit - jel.debit), 0.00) AS drawer_spend
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.session_id = ? AND coa.account_code = '1010' AND ${DRAWER_SPEND_FILTER_SQL}`, [s.id],
    );
    const expected = computeExpectedCash({ openingFloat: s.opening_float, cashSales: cash.cash_sales, drawerSpend: spend.drawer_spend });
    rows.push({
      shiftId: s.id, openedBy: s.opened_by, openedManila: String(s.opened_manila).slice(0, 19),
      openingFloat: Number(s.opening_float), orders: cash.orders, cashSales: Number(cash.cash_sales),
      cashSpentFromDrawer: Number(spend.drawer_spend), expectedCashToCount: expected,
    });
  }
  console.table(rows);
  if (!rows.length) console.log("No open shifts.");
} finally {
  await pool.end();
}
