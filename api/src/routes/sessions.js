import { Router } from "express";
import pool from "../database.js";
import { httpError, requireAuth, requireRole } from "../middleware/auth.js";
import {
  getManilaDateString,
  isValidIsoDateOnly,
  postBalancedEntry,
  round2,
  stripCostFromNote,
  summarizeIncomeStatementLines,
} from "../utils/ledgerService.js";
import { parseStrictFiniteNumber } from "../utils/wasteMeasurement.js";
import { computeExpectedCash, DRAWER_SPEND_FILTER_SQL, SESSION_DRAWER_SPEND_JOIN_SQL } from "../utils/drawerCash.js";
import { DRAWER_DEFAULTS, normalizeDrawerThresholds } from "../../../shared/drawerThresholds.js";
import { getAssetTotalsAsOf, nextDateOnly } from "../services/financesReportService.js";

const router = Router();

const peso = (value) => `₱${Number(value || 0).toFixed(2)}`;

// What the books say is in the cash drawer (account 1010), and whether another shift is still open.
async function readDrawerBook(executor, { lock = false } = {}) {
  if (lock) {
    // Serialise shift opens against each other so two cashiers can't both reconcile the same drawer.
    await executor.execute("SELECT id FROM chart_of_accounts WHERE account_code = '1010' FOR UPDATE");
  }
  const [[balanceRow]] = await executor.execute(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0.00) AS balance
       FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.account_code = '1010'`,
  );
  const [[openRow]] = await executor.execute("SELECT COUNT(*) AS open_count FROM cashier_sessions WHERE status = 'open'");
  return {
    bookCash: round2(balanceRow?.balance || 0),
    otherShiftOpen: Number(openRow?.open_count || 0) > 0,
  };
}

async function loadDrawerLimits(executor) {
  try {
    const [[row]] = await executor.query("SELECT drawer_variance_ok, drawer_variance_review FROM business_settings WHERE id = 1 LIMIT 1");
    return normalizeDrawerThresholds(row?.drawer_variance_ok, row?.drawer_variance_review);
  } catch (error) {
    if (Number(error?.errno) === 1054) return { ...DRAWER_DEFAULTS };
    throw error;
  }
}

function mapSessionRow(row) {
  const openingFloat = Number(row.opening_float || 0);
  const cashSales = Number(row.cash_sales || 0);
  const cashRestocks = Number(row.cash_restocks || 0);
  const liveExpectedCash = computeExpectedCash({ openingFloat, cashSales, drawerSpend: cashRestocks });
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    cashierName: row.cashier_display_name || row.cashier_name_snapshot,
    cashierNameSnapshot: row.cashier_name_snapshot,
    terminalLabel: row.terminal_label,
    openedAt: new Date(row.opened_at).toISOString(),
    closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
    status: row.status,
    openingFloat,
    openingBookCash: row.opening_book_cash == null ? null : Number(row.opening_book_cash),
    openingVariance: row.opening_variance == null ? null : Number(row.opening_variance),
    openingNote: row.opening_note || "",
    expectedCash: row.expected_cash != null ? Number(row.expected_cash) : liveExpectedCash,
    countedCash: row.counted_cash == null ? null : Number(row.counted_cash),
    variance: row.variance == null ? null : Number(row.variance),
    closingNotes: row.closing_notes || "",
    closedBy: row.closed_by == null ? null : Number(row.closed_by),
    closedByName: row.closed_by_name || null,
    ordersCount: Number(row.orders_count || 0),
    paidOrdersCount: Number(row.paid_orders_count || 0),
    voidedOrdersCount: Number(row.voided_orders_count || 0),
    paidSales: Number(Number(row.paid_sales || 0).toFixed(2)),
    cashSales: Number(cashSales.toFixed(2)),
    gcashSales: Number(Number(row.gcash_sales || 0).toFixed(2)),
    cardSales: Number(Number(row.card_sales || 0).toFixed(2)),
    movementsCount: Number(row.movements_count || 0),
  };
}

const SESSION_AGGREGATE_SQL = `
  SELECT cs.*,
         NULLIF(u.display_name, '') AS cashier_display_name,
         COALESCE(NULLIF(uc.display_name, ''), uc.username) AS closed_by_name,
         COALESCE(os.orders_count, 0) AS orders_count,
         COALESCE(os.paid_orders_count, 0) AS paid_orders_count,
         COALESCE(os.voided_orders_count, 0) AS voided_orders_count,
         COALESCE(os.paid_sales, 0) AS paid_sales,
         COALESCE(os.cash_sales, 0) AS cash_sales,
         COALESCE(os.gcash_sales, 0) AS gcash_sales,
         COALESCE(os.card_sales, 0) AS card_sales,
         COALESCE(ms.movements_count, 0) AS movements_count,
         COALESCE(rs.cash_restocks, 0) AS cash_restocks
    FROM cashier_sessions cs
    LEFT JOIN users u ON u.id = cs.user_id
    LEFT JOIN users uc ON uc.id = cs.closed_by
    LEFT JOIN (
      SELECT session_id,
             COUNT(*) AS orders_count,
             SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' THEN 1 ELSE 0 END) AS paid_orders_count,
             SUM(CASE WHEN order_status = 'Cancelled' THEN 1 ELSE 0 END) AS voided_orders_count,
             COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' THEN total ELSE 0 END), 0) AS paid_sales,
             COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' AND payment_method = 'Cash' THEN total ELSE 0 END), 0) AS cash_sales,
             COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' AND payment_method = 'GCash' THEN total ELSE 0 END), 0) AS gcash_sales,
             COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' AND payment_method = 'Card' THEN total ELSE 0 END), 0) AS card_sales
        FROM orders
       WHERE session_id IS NOT NULL
       GROUP BY session_id
    ) os ON os.session_id = cs.id
    LEFT JOIN (
      SELECT session_id, COUNT(*) AS movements_count
        FROM inventory_movements
       WHERE session_id IS NOT NULL
       GROUP BY session_id
    ) ms ON ms.session_id = cs.id
    ${SESSION_DRAWER_SPEND_JOIN_SQL}
`;

async function fetchSessionById(sessionId) {
  const [[row]] = await pool.execute(`${SESSION_AGGREGATE_SQL} WHERE cs.id = ? LIMIT 1`, [sessionId]);
  return row ? mapSessionRow(row) : null;
}

router.get("/", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const { userId, status, from, to } = request.query || {};
  const isAdmin = request.authUser.role === "admin";
  const conditions = [];
  const params = [];

  if (!isAdmin) {
    if (userId !== undefined && userId !== "" && Number(userId) !== Number(request.authUser.sub)) {
      throw httpError(403, "You can only view your own register sessions.");
    }
    conditions.push("cs.user_id = ?");
    params.push(request.authUser.sub);
  } else if (userId !== undefined && userId !== "") {
    const parsedUserId = Number(userId);
    if (!Number.isSafeInteger(parsedUserId) || parsedUserId <= 0) throw httpError(400, "Invalid userId filter.");
    conditions.push("cs.user_id = ?");
    params.push(parsedUserId);
  }

  if (status !== undefined && status !== "") {
    const cleanStatus = String(status).trim().toLowerCase();
    if (!["open", "closed"].includes(cleanStatus)) throw httpError(400, "Status must be 'open' or 'closed'.");
    conditions.push("cs.status = ?");
    params.push(cleanStatus);
  }
  if (from !== undefined && from !== "") {
    if (!isValidIsoDateOnly(from)) throw httpError(400, "Invalid 'from' date. Expected YYYY-MM-DD.");
    conditions.push("cs.opened_at >= ?");
    params.push(`${from} 00:00:00`);
  }
  if (to !== undefined && to !== "") {
    if (!isValidIsoDateOnly(to)) throw httpError(400, "Invalid 'to' date. Expected YYYY-MM-DD.");
    conditions.push("cs.opened_at <= ?");
    params.push(`${to} 23:59:59`);
  }
  if (from && to && String(from) > String(to)) {
    throw httpError(400, "Start date must be on or before end date.");
  }

  const page = Math.max(1, Number.parseInt(request.query?.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(request.query?.limit, 10) || 25));
  const offset = (page - 1) * limit;
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM cashier_sessions cs ${whereClause}`,
    params,
  );
  const [rows] = await pool.query(
    `${SESSION_AGGREGATE_SQL} ${whereClause} ORDER BY cs.opened_at DESC, cs.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  response.json({
    items: rows.map(mapSessionRow),
    total: Number(countRow?.total || 0),
    page,
    limit,
  });
});

router.get("/current", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const [[row]] = await pool.execute(
    `${SESSION_AGGREGATE_SQL}
      WHERE cs.user_id = ? AND cs.status = 'open'
      ORDER BY cs.opened_at DESC, cs.id DESC
      LIMIT 1`,
    [request.authUser.sub],
  );
  response.json({ session: row ? mapSessionRow(row) : null });
});

// Pre-fills the opening float with what the books say is in the drawer.
router.get("/drawer-book", requireAuth, requireRole("admin", "staff"), async (_request, response) => {
  const drawer = await readDrawerBook(pool);
  const limits = await loadDrawerLimits(pool);
  response.json({
    bookCash: drawer.otherShiftOpen ? null : drawer.bookCash,
    otherShiftOpen: drawer.otherShiftOpen,
    reviewLimit: limits.review,
  });
});

router.post("/open", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const rawFloat = request.body?.openingFloat ?? 0;
  const openingFloat = rawFloat === "" || rawFloat == null ? 0 : Number(rawFloat);
  if (!Number.isFinite(openingFloat) || openingFloat < 0 || openingFloat > 10_000_000) {
    throw httpError(400, "Opening float must be a non-negative amount.");
  }
  const terminalLabel = String(request.body?.terminalLabel || "Counter 1").trim().slice(0, 80) || "Counter 1";
  const cashierNameSnapshot = String(request.authUser?.displayName || request.authUser?.username || "Staff").slice(0, 100);
  const floatNote = String(request.body?.floatNote || "").trim().slice(0, 255);
  const cleanFloat = round2(openingFloat);

  const connection = await pool.getConnection();
  let sessionId;
  try {
    await connection.beginTransaction();
    // Plain read avoids InnoDB gap-lock deadlocks when two concurrent requests race to insert;
    // uq_cashier_sessions_open_user enforces single-open-shift uniqueness atomically at INSERT time.
    const [[existingOpen]] = await connection.execute(
      "SELECT id FROM cashier_sessions WHERE open_user_id = ? LIMIT 1",
      [request.authUser.sub],
    );
    if (existingOpen) {
      throw httpError(409, "You already have an open register session. Close it before opening a new one.");
    }

    // Check the counted float against what the books say is in the drawer (account 1010).
    // Skipped while another shift is open: that shift is still moving the same drawer.
    // A difference up to the "review" drawer limit is posted as over/short so the books match the
    // drawer again. A bigger one is never posted automatically (one miscount must not swing the
    // profit report): it is saved on the shift and the owner is told to sort it out in Finance.
    // Opening a shift is never blocked, so the store can always trade.
    const drawer = await readDrawerBook(connection, { lock: true });
    let openingBookCash = null;
    let openingVariance = null;
    let postOpeningVariance = false;
    if (!drawer.otherShiftOpen) {
      openingBookCash = drawer.bookCash;
      openingVariance = round2(cleanFloat - openingBookCash);
      if (Math.abs(openingVariance) < 0.01) {
        openingVariance = 0;
      } else {
        const { review } = await loadDrawerLimits(connection);
        postOpeningVariance = Math.abs(openingVariance) <= review;
      }
    }

    const [result] = await connection.execute(
      `INSERT INTO cashier_sessions (user_id, cashier_name_snapshot, terminal_label, opening_float, opening_book_cash, opening_variance, opening_note, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
      [request.authUser.sub, cashierNameSnapshot, terminalLabel, cleanFloat, openingBookCash, openingVariance, floatNote || null],
    );
    sessionId = result.insertId;

    if (openingVariance && postOpeningVariance) {
      const absVariance = round2(Math.abs(openingVariance));
      const isShortage = openingVariance < 0;
      await postBalancedEntry(connection, {
        entryType: "adjustment",
        memo: (isShortage
          ? `Cash drawer short at opening of Shift #${sessionId}: -₱${absVariance.toFixed(2)} (${floatNote || "no reason given"})`
          : `Cash drawer over at opening of Shift #${sessionId}: +₱${absVariance.toFixed(2)} (${floatNote})`).slice(0, 255),
        referenceNumber: `SHIFT-${sessionId}-OPEN`,
        sessionId,
        idempotencyKey: `session:${sessionId}:opening_variance`,
        createdBy: request.authUser.sub,
        lines: isShortage
          ? [
              { accountCode: "6040", debit: absVariance, credit: 0, lineMemo: `Cash short at opening of shift #${sessionId}` },
              { accountCode: "1010", debit: 0, credit: absVariance, lineMemo: `Drawer matched to counted float, shift #${sessionId}` },
            ]
          : [
              { accountCode: "1010", debit: absVariance, credit: 0, lineMemo: `Cash over at opening of shift #${sessionId}` },
              { accountCode: "6040", debit: 0, credit: absVariance, lineMemo: `Drawer matched to counted float, shift #${sessionId}` },
            ],
      });
    }
    if (openingVariance && !postOpeningVariance) {
      const gap = round2(Math.abs(openingVariance));
      await connection.execute(
        `INSERT INTO notifications (user_id, event_key, type, title, message)
         SELECT id, ?, 'drawer_opening_gap', ?, ?
           FROM users
          WHERE is_active = TRUE AND role = 'admin'
         ON DUPLICATE KEY UPDATE event_key = VALUES(event_key)`,
        [
          `drawer-opening-gap-${sessionId}`,
          `Cash drawer ${openingVariance < 0 ? "short" : "over"} by ${peso(gap)} at shift opening`.slice(0, 180),
          `${cashierNameSnapshot} opened Shift #${sessionId} with ${peso(cleanFloat)}, but the books say ${peso(openingBookCash)} should be in the drawer. This was too big to post automatically. In Finance, record where the money went (for example Move Money Between Accounts or Owner Withdrawal), or record the shortage as an adjustment.${floatNote ? ` Cashier's reason: ${floatNote}` : ""}`.slice(0, 1000),
        ],
      );
    }

    // Ensure Beginning-of-Day (BOD) asset snapshot exists for today
    const today = getManilaDateString();
    const [[existingSnapshot]] = await connection.execute(
      "SELECT id, status FROM store_daily_asset_snapshots WHERE business_date = ? LIMIT 1 FOR UPDATE",
      [today]
    );
    if (!existingSnapshot) {
      const [coaRows] = await connection.query(
        `SELECT coa.account_code, COALESCE(v.current_balance, 0.00) AS balance
           FROM chart_of_accounts coa
           LEFT JOIN view_account_balances v ON v.id = coa.id
          WHERE coa.is_active = TRUE`
      );
      const accMap = new Map(coaRows.map((r) => [r.account_code, Number(r.balance || 0)]));
      const liquid = Number(((accMap.get("1010") || 0) + (accMap.get("1020") || 0) + (accMap.get("1030") || 0) + (accMap.get("1040") || 0)).toFixed(2));
      const equipment = round2((accMap.get("1510") || 0) - (accMap.get("1520") || 0));

      const [[invRow]] = await connection.query(
        "SELECT COALESCE(SUM(quantity * unit_cost), 0.00) AS inv_val FROM inventory_items WHERE is_archived = FALSE"
      );
      const inventoryVal = Number(Number(invRow?.inv_val || 0).toFixed(2));
      const totalAssets = Number((liquid + inventoryVal + equipment).toFixed(2));

      await connection.execute(
        `INSERT INTO store_daily_asset_snapshots (
           business_date, status, opening_liquid_assets, opening_inventory_value,
           opening_non_current_assets, opening_total_assets, opened_by
         ) VALUES (?, 'open', ?, ?, ?, ?, ?)`,
        [today, liquid, inventoryVal, equipment, totalAssets, request.authUser.sub]
      );
    } else if (existingSnapshot.status === "closed") {
      await connection.execute(
        "UPDATE store_daily_asset_snapshots SET status = 'open' WHERE id = ?",
        [existingSnapshot.id]
      );
    }

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    if (error?.code === "ER_DUP_ENTRY") {
      throw httpError(409, "You already have an open register session. Close it before opening a new one.");
    }
    throw error;
  } finally {
    connection.release();
  }

  response.status(201).json({ session: await fetchSessionById(sessionId) });
});

router.post("/:id/close", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const sessionId = Number(request.params.id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw httpError(400, "Invalid session ID.");

  const rawCounted = request.body?.countedCash;
  if (rawCounted === undefined || rawCounted === null || String(rawCounted).trim() === "") {
    throw httpError(400, "Counted drawer cash is required to close a shift.");
  }
  const countedCash = parseStrictFiniteNumber(rawCounted);
  if (countedCash === null || countedCash < 0 || countedCash > 10_000_000) {
    throw httpError(400, "Counted cash must be a non-negative amount.");
  }
  const closingNotes = String(request.body?.closingNotes || "").trim().slice(0, 500) || null;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[session]] = await connection.execute(
      "SELECT * FROM cashier_sessions WHERE id = ? FOR UPDATE",
      [sessionId],
    );
    if (!session) throw httpError(404, "Register session not found.");
    if (request.authUser.role !== "admin" && Number(session.user_id) !== Number(request.authUser.sub)) {
      throw httpError(403, "You do not have permission to close this register session.");
    }
    if (session.status !== "open") {
      throw httpError(409, "This register session is already closed.");
    }

    const [[cashRow]] = await connection.execute(
      `SELECT COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND order_status <> 'Cancelled' AND payment_method = 'Cash' THEN total ELSE 0 END), 0) AS cash_sales
         FROM orders
        WHERE session_id = ?`,
      [sessionId],
    );
    const [[restockRow]] = await connection.execute(
      `SELECT COALESCE(SUM(jel.credit - jel.debit), 0.00) AS cash_restocks
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.session_id = ?
          AND coa.account_code = '1010'
          AND ${DRAWER_SPEND_FILTER_SQL}`,
      [sessionId],
    );
    const expectedCash = computeExpectedCash({
      openingFloat: session.opening_float,
      cashSales: cashRow?.cash_sales,
      drawerSpend: restockRow?.cash_restocks,
    });
    const roundedCounted = Number(countedCash.toFixed(2));
    const variance = Number((roundedCounted - expectedCash).toFixed(2));

    await connection.execute(
      `UPDATE cashier_sessions
          SET status = 'closed',
              closed_at = CURRENT_TIMESTAMP,
              expected_cash = ?,
              counted_cash = ?,
              variance = ?,
              closing_notes = ?,
              closed_by = ?
        WHERE id = ?`,
      [expectedCash, roundedCounted, variance, closingNotes, request.authUser.sub, sessionId],
    );

    if (Math.abs(variance) >= 0.01) {
      const absVariance = round2(Math.abs(variance));
      const isShortage = variance < 0;
      await postBalancedEntry(connection, {
        entryType: "adjustment",
        memo: isShortage
          ? `Cash drawer shortage on Shift #${sessionId}: -₱${absVariance.toFixed(2)}`
          : `Cash drawer overage on Shift #${sessionId}: +₱${absVariance.toFixed(2)}`,
        referenceNumber: `SHIFT-${sessionId}`,
        sessionId,
        idempotencyKey: `session:${sessionId}:cash_variance`,
        createdBy: request.authUser.sub,
        lines: isShortage
          ? [
              { accountCode: "6040", debit: absVariance, credit: 0, lineMemo: `Cash shortage on shift #${sessionId}` },
              { accountCode: "1010", debit: 0, credit: absVariance, lineMemo: `Cash drawer reconciled on shift #${sessionId}` },
            ]
          : [
              { accountCode: "1010", debit: absVariance, credit: 0, lineMemo: `Cash overage on shift #${sessionId}` },
              { accountCode: "6040", debit: 0, credit: absVariance, lineMemo: `Cash drawer variance credit on shift #${sessionId}` },
            ],
      });
    }

    // Update store daily asset snapshot strictly tied to the session's Manila open date
    // (never fall back to todayManila so overnight shifts never contaminate the next day's snapshot).
    const sessionBusinessDate = getManilaDateString(new Date(session.opened_at));
    const [[existingSnapshot]] = await connection.execute(
      "SELECT * FROM store_daily_asset_snapshots WHERE business_date = ? LIMIT 1 FOR UPDATE",
      [sessionBusinessDate]
    );
    if (existingSnapshot) {
      const targetDate = sessionBusinessDate;
      const [[openSiblings]] = await connection.execute(
        `SELECT COUNT(*) AS open_count
           FROM cashier_sessions
          WHERE status = 'open'
            AND id <> ?
            AND opened_at >= CONCAT(?, ' 00:00:00')
            AND opened_at <= CONCAT(?, ' 23:59:59')`,
        [sessionId, sessionBusinessDate, sessionBusinessDate]
      );
      const nextSnapStatus = Number(openSiblings?.open_count || 0) === 0 ? "closed" : "open";

      let liquid;
      let equipment;
      let inventoryVal;
      if (sessionBusinessDate < getManilaDateString()) {
        // The shift is closed on a later day than it opened. Today's live balances would carry every
        // later restock, top-up and sale into that day's closing value, so read the books as they
        // stood at the end of the shift's own day instead (1050 follows the Inventory page).
        const asOf = await getAssetTotalsAsOf(connection, `${nextDateOnly(sessionBusinessDate)} 00:00:00`);
        liquid = asOf.liquid;
        equipment = asOf.equipment;
        inventoryVal = asOf.inventory;
      } else {
        const [coaRows] = await connection.query(
          `SELECT coa.account_code, COALESCE(v.current_balance, 0.00) AS balance
             FROM chart_of_accounts coa
             LEFT JOIN view_account_balances v ON v.id = coa.id
            WHERE coa.is_active = TRUE`
        );
        const accMap = new Map(coaRows.map((r) => [r.account_code, Number(r.balance || 0)]));
        liquid = round2((accMap.get("1010") || 0) + (accMap.get("1020") || 0) + (accMap.get("1030") || 0) + (accMap.get("1040") || 0));
        equipment = round2((accMap.get("1510") || 0) - (accMap.get("1520") || 0));

        const [[invRow]] = await connection.query(
          "SELECT COALESCE(SUM(quantity * unit_cost), 0.00) AS inv_val FROM inventory_items WHERE is_archived = FALSE"
        );
        inventoryVal = round2(invRow?.inv_val || 0);
      }
      const totalClosingAssets = round2(liquid + inventoryVal + equipment);
      const openingTotal = Number(existingSnapshot.opening_total_assets || 0);
      const delta = round2(totalClosingAssets - openingTotal);

      // Compute full daily performance & ledger metrics for this businessDate:
      // je.entry_date is the GL accounting date (+08:00 Manila), whereas cashier_sessions.opened_at /
      // orders.created_at track operational event timestamps. Unclamped totals match P&L and GET /accounts.
      const [dailyJeLines] = await connection.execute(
        `SELECT coa.account_code,
                coa.account_name,
                coa.account_category,
                coa.normal_balance,
                coa.report_section,
                coa.expense_group,
                je.entry_type,
                COALESCE(SUM(jel.debit), 0.00) AS total_debit,
                COALESCE(SUM(jel.credit), 0.00) AS total_credit
           FROM journal_entries je
           JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
           JOIN chart_of_accounts coa ON coa.id = jel.account_id
          WHERE je.entry_date >= CONCAT(?, ' 00:00:00')
            AND je.entry_date <= CONCAT(?, ' 23:59:59')
          GROUP BY coa.account_code, coa.account_name, coa.account_category, coa.normal_balance, coa.report_section, coa.expense_group, je.entry_type`,
        [targetDate, targetDate]
      );

      const pnl = summarizeIncomeStatementLines(dailyJeLines, { clampSections: false });
      let capitalInjections = 0;
      let ownerWithdrawals = 0;

      for (const l of dailyJeLines) {
        const debit = Number(l.total_debit || 0);
        const credit = Number(l.total_credit || 0);
        if (l.account_code === "3010" && l.entry_type === "capital_injection") capitalInjections += (credit - debit);
        else if (l.account_code === "3020") ownerWithdrawals += (debit - credit);
      }

      const [[varianceSum]] = await connection.execute(
        `SELECT COALESCE(SUM(variance), 0.00) AS day_variance
           FROM cashier_sessions
          WHERE status = 'closed'
            AND opened_at >= CONCAT(?, ' 00:00:00')
            AND opened_at <= CONCAT(?, ' 23:59:59')`,
        [sessionBusinessDate, sessionBusinessDate]
      );

      await connection.execute(
        `UPDATE store_daily_asset_snapshots
            SET status = ?,
                closing_liquid_assets = ?,
                closing_inventory_value = ?,
                closing_non_current_assets = ?,
                closing_total_assets = ?,
                gross_sales = ?,
                discounts_granted = ?,
                net_sales = ?,
                cogs_consumed = ?,
                gross_profit = ?,
                operating_expenses = ?,
                net_operating_profit = ?,
                capital_injections = ?,
                owner_withdrawals = ?,
                drawer_variance = ?,
                spoilage_shrinkage = ?,
                net_asset_delta = ?,
                closed_by = ?,
                closed_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [
          nextSnapStatus,
          liquid,
          inventoryVal,
          equipment,
          totalClosingAssets,
          pnl.grossSales,
          pnl.discounts,
          pnl.netSales,
          pnl.cogs,
          pnl.grossProfit,
          pnl.totalOperatingExpenses,
          pnl.netOperatingProfit,
          round2(Math.max(0, capitalInjections)),
          round2(Math.max(0, ownerWithdrawals)),
          round2(varianceSum?.day_variance || 0),
          // Spoilage + stock count corrections, the same two parts cogs_consumed includes.
          round2(Number(pnl.foodSpoilageCogs || 0) + Number(pnl.inventoryShrinkage || 0)),
          delta,
          request.authUser.sub,
          existingSnapshot.id,
        ]
      );
    }

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  response.json({ session: await fetchSessionById(sessionId) });
});

router.get("/:id", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const sessionId = Number(request.params.id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw httpError(400, "Invalid session ID.");

  const session = await fetchSessionById(sessionId);
  if (!session) throw httpError(404, "Register session not found.");
  if (request.authUser.role !== "admin" && Number(session.userId) !== Number(request.authUser.sub)) {
    throw httpError(403, "You do not have permission to view this register session.");
  }

  const isAdmin = request.authUser.role === "admin";
  const page = Math.max(1, Number.parseInt(request.query?.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, Number.parseInt(request.query?.limit, 10) || 100));
  const offset = (page - 1) * limit;

  const [[orderCountRow], [orders]] = await Promise.all([
    pool.execute("SELECT COUNT(*) AS total FROM orders WHERE session_id = ?", [sessionId]),
    pool.query(
      `SELECT o.*, NULLIF(u.display_name, '') AS creator_display_name
         FROM orders o
         LEFT JOIN users u ON u.id = o.created_by
        WHERE o.session_id = ?
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT ? OFFSET ?`,
      [sessionId, limit, offset],
    ),
  ]);

  let orderItems = [];
  let orderAddons = [];
  if (orders.length > 0) {
    const orderIds = orders.map((o) => o.id);
    const marks = orderIds.map(() => "?").join(",");
    const [itemRes, addonRes] = await Promise.all([
      pool.execute(
        `SELECT oi.*, p.name AS current_product_name
           FROM order_items oi
           LEFT JOIN menu_products p ON p.id = oi.product_id
          WHERE oi.order_id IN (${marks})
          ORDER BY oi.id`,
        orderIds,
      ),
      pool.execute(
        `SELECT oia.*, oi.order_id
           FROM order_item_addons oia
           JOIN order_items oi ON oi.id = oia.order_item_id
          WHERE oi.order_id IN (${marks})
          ORDER BY oia.id`,
        orderIds,
      ),
    ]);
    orderItems = itemRes[0];
    orderAddons = addonRes[0];
  }

  const itemsByOrderId = new Map();
  for (const item of orderItems) {
    const key = Number(item.order_id);
    let list = itemsByOrderId.get(key);
    if (!list) {
      list = [];
      itemsByOrderId.set(key, list);
    }
    list.push(item);
  }
  const addonsByItemId = new Map();
  for (const addon of orderAddons) {
    const key = Number(addon.order_item_id);
    let list = addonsByItemId.get(key);
    if (!list) {
      list = [];
      addonsByItemId.set(key, list);
    }
    list.push(addon);
  }

  const mappedOrders = orders.map((order) => ({
    id: order.order_number,
    customer: order.customer_name,
    cashier: order.cashier_name || order.creator_display_name || "Staff",
    createdById: order.created_by == null ? null : Number(order.created_by),
    total: Number(order.total),
    status: order.order_status,
    type: order.order_type,
    payment: order.payment_status,
    paymentMethod: order.payment_method,
    paidAt: order.paid_at ? new Date(order.paid_at).toISOString() : null,
    cashTendered: order.cash_tendered == null ? null : Number(order.cash_tendered),
    changeDue: order.change_due == null ? null : Number(order.change_due),
    voidReason: order.void_reason || null,
    voidedAt: order.voided_at ? new Date(order.voided_at).toISOString() : null,
    notes: order.notes || null,
    createdAt: new Date(order.created_at).toISOString(),
    items: (itemsByOrderId.get(Number(order.id)) || []).map((item) => ({
      id: Number(item.id),
      productId: item.product_id == null ? null : Number(item.product_id),
      title: item.product_name_snapshot || item.current_product_name,
      quantity: Number(item.quantity),
      price: Number(item.unit_price),
      ...(isAdmin ? { unitCost: item.unit_cost_snapshot == null ? null : Number(item.unit_cost_snapshot) } : {}),
      size: item.size_label,
      flavor: item.flavor_label || null,
      category: item.category_name_snapshot || "Menu item",
      sugarLevel: item.sugar_level,
      addons: (addonsByItemId.get(Number(item.id)) || []).map((addon) => addon.addon_name_snapshot),
      instructions: item.instructions,
    })),
  }));

  const [productRows] = await pool.execute(
    `SELECT oi.product_id,
            oi.product_name_snapshot,
            oi.size_label,
            COALESCE(SUM(oi.quantity), 0) AS units_sold,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS sales,
            COALESCE(SUM(
              COALESCE(
                NULLIF(oic_sum.consumption_cost, 0),
                oi.quantity * COALESCE(NULLIF(oi.unit_cost_snapshot, 0), NULLIF(mp.cost_price, 0), 0)
              )
            ), 0) AS cogs
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN menu_products mp ON mp.id = oi.product_id
       LEFT JOIN (
         SELECT order_item_id, SUM(line_cost) AS consumption_cost
           FROM order_inventory_consumptions
          WHERE order_item_id IS NOT NULL AND reversed_at IS NULL
          GROUP BY order_item_id
       ) oic_sum ON oic_sum.order_item_id = oi.id
      WHERE o.session_id = ?
        AND o.payment_status = 'Paid'
        AND o.order_status <> 'Cancelled'
      GROUP BY oi.product_id, oi.product_name_snapshot, oi.size_label
      ORDER BY sales DESC, units_sold DESC`,
    [sessionId],
  );

  const productBreakdown = productRows.map((row) => {
    const sales = Number(Number(row.sales || 0).toFixed(2));
    const cogs = Number(Number(row.cogs || 0).toFixed(2));
    return {
      productId: row.product_id == null ? null : Number(row.product_id),
      productName: row.product_name_snapshot,
      sizeLabel: row.size_label || "Regular",
      unitsSold: Number(row.units_sold || 0),
      sales,
      ...(isAdmin ? {
        cogs,
        grossProfit: Number((sales - cogs).toFixed(2)),
      } : {}),
    };
  });

  const [paymentRows] = await pool.execute(
    `SELECT COALESCE(payment_method, 'Cash') AS method,
            COUNT(*) AS orders_count,
            COALESCE(SUM(total), 0) AS sales
       FROM orders
      WHERE session_id = ?
        AND payment_status = 'Paid'
        AND order_status <> 'Cancelled'
      GROUP BY COALESCE(payment_method, 'Cash')`,
    [sessionId],
  );
  const paymentBreakdown = paymentRows.map((row) => ({
    method: row.method,
    ordersCount: Number(row.orders_count || 0),
    sales: Number(Number(row.sales || 0).toFixed(2)),
  }));

  const [movementRows] = await pool.execute(
    `SELECT m.*,
            COALESCE(ii.name, m.item_name_snapshot) AS item_name,
            ii.unit AS current_item_unit,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(m.actor_name_snapshot, ''), u.username, 'System') AS actor_name,
            o.order_number
       FROM inventory_movements m
       LEFT JOIN inventory_items ii ON ii.id = m.inventory_item_id
       LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN orders o ON o.id = m.order_id
      WHERE m.session_id = ?
      ORDER BY m.created_at DESC, m.id DESC`,
    [sessionId],
  );
  const movements = movementRows.map((row) => ({
    id: Number(row.id),
    itemId: Number(row.inventory_item_id),
    itemName: row.item_name || row.item_name_snapshot || "Unknown Item",
    type: row.movement_type,
    quantityChange: Number(row.quantity_change),
    beforeQuantity: row.before_quantity == null ? null : Number(row.before_quantity),
    afterQuantity: row.after_quantity == null ? null : Number(row.after_quantity),
    unit: row.unit || row.current_item_unit || null,
    ...(isAdmin ? {
      batchCost: row.batch_cost == null ? null : Number(row.batch_cost),
      unitCostBefore: row.unit_cost_before == null ? null : Number(row.unit_cost_before),
      unitCostAfter: row.unit_cost_after == null ? null : Number(row.unit_cost_after),
    } : {}),
    supplierName: row.supplier_name || null,
    referenceNo: row.reference_no || null,
    orderId: row.order_id == null ? null : Number(row.order_id),
    orderNumber: row.order_number || null,
    note: isAdmin
      ? (row.note || "")
      : stripCostFromNote(row.note || ""),
    actor: row.actor_name || "System",
    timestamp: new Date(row.created_at).toISOString(),
  }));

  response.json({
    session,
    orders: mappedOrders,
    ordersTotal: Number(orderCountRow?.[0]?.total ?? mappedOrders.length),
    ordersPage: page,
    ordersLimit: limit,
    productBreakdown,
    paymentBreakdown,
    movements,
  });
});

export default router;
