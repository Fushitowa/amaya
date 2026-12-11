import pool from "../database.js";
import {
  round2,
  getManilaDateString,
  assertValidDateRange,
  parseBoundedPositiveInt,
  summarizeIncomeStatementLines,
  isValidIsoDateOnly,
} from "../utils/ledgerService.js";
import { httpError } from "../middleware/auth.js";
import { LIQUID_ACCOUNT_CODES, BS_LABELS } from "../utils/coaConstants.js";
import { formatDbDateOnly } from "../../../shared/manilaDate.js";

export function summarizeBalanceSheetAccounts(accounts = []) {
  const accountMap = new Map();
  const currentAssets = [];
  const nonCurrentAssets = [];
  const currentLiabilities = [];

  let totalCurrentAssets = 0;
  let grossEquipment = 0;
  let accumulatedDepreciation = 0;
  let netEquipment = 0;
  let totalLiabilities = 0;

  for (const acc of accounts) {
    const code = String(acc.account_code);
    const bal = round2(acc.current_balance);
    accountMap.set(code, bal);
    if (acc.report_section !== "balance_sheet") continue;

    if (acc.account_category === "asset") {
      const isContra = String(acc.normal_balance).toLowerCase() === "credit";
      const signed = isContra ? -bal : bal;
      if (LIQUID_ACCOUNT_CODES.has(code) || code === "1050") {
        currentAssets.push({
          accountCode: code,
          accountName: BS_LABELS[code] || acc.account_name,
          amount: bal,
        });
        totalCurrentAssets += signed;
      } else {
        nonCurrentAssets.push({
          accountCode: code,
          accountName: BS_LABELS[code] || acc.account_name,
          amount: bal,
          ...(isContra ? { isContra: true } : {}),
        });
        if (isContra) accumulatedDepreciation += bal;
        else grossEquipment += bal;
        netEquipment += signed;
      }
    } else if (acc.account_category === "liability") {
      const isCreditNormal = String(acc.normal_balance).toLowerCase() === "credit";
      const signed = isCreditNormal ? bal : -bal;
      currentLiabilities.push({
        accountCode: code,
        accountName: BS_LABELS[code] || acc.account_name,
        amount: signed,
      });
      totalLiabilities += signed;
    }
  }

  const roundedGrossEquip = round2(grossEquipment);
  const roundedAccumDepr = round2(accumulatedDepreciation);
  const roundedNetEquip = round2(netEquipment);
  const roundedTotalCurrent = round2(totalCurrentAssets);

  return {
    accountMap,
    currentAssets,
    nonCurrentAssets,
    grossEquipment: roundedGrossEquip,
    accumulatedDepreciation: roundedAccumDepr,
    netEquipment: roundedNetEquip,
    totalAssets: round2(roundedTotalCurrent + roundedNetEquip),
    currentLiabilities,
    totalLiabilities: round2(totalLiabilities),
    ownerCapital: accountMap.get("3010") || 0.00,
    ownerDrawings: accountMap.get("3020") || 0.00,
  };
}

const ACTIVE_COA_VIEW_SQL = `
  SELECT coa.id,
         coa.account_code,
         coa.account_name,
         coa.account_category,
         coa.normal_balance,
         coa.report_section,
         coa.expense_group,
         COALESCE(v.total_debits, 0.00) AS total_debits,
         COALESCE(v.total_credits, 0.00) AS total_credits,
         COALESCE(v.current_balance, 0.00) AS current_balance
    FROM chart_of_accounts coa
    LEFT JOIN view_account_balances v ON v.id = coa.id
   WHERE coa.is_active = TRUE
   ORDER BY coa.account_code ASC`;

export async function getTrialBalanceReport() {
  const [rows] = await pool.query(ACTIVE_COA_VIEW_SQL);

  let totalDebits = 0;
  let totalCredits = 0;
  for (const row of rows) {
    totalDebits += Number(row.total_debits || 0);
    totalCredits += Number(row.total_credits || 0);
  }

  const roundedDebits = round2(totalDebits);
  const roundedCredits = round2(totalCredits);
  const isBalanced = Math.abs(roundedDebits - roundedCredits) < 0.005;

  return {
    accounts: rows.map((r) => ({
      id: Number(r.id),
      accountCode: r.account_code,
      accountName: r.account_name,
      category: r.account_category,
      normalBalance: r.normal_balance,
      reportSection: r.report_section,
      expenseGroup: r.expense_group || null,
      totalDebits: round2(r.total_debits),
      totalCredits: round2(r.total_credits),
      currentBalance: round2(r.current_balance),
    })),
    totalDebits: roundedDebits,
    totalCredits: roundedCredits,
    isBalanced,
  };
}

export async function getAccountsAndAssetsReport(rawFrom, rawTo) {
  const { from, to } = assertValidDateRange(rawFrom, rawTo);
  const [accounts] = await pool.query(ACTIVE_COA_VIEW_SQL);

  const [[invRow]] = await pool.query(
    "SELECT COALESCE(SUM(quantity * unit_cost), 0.00) AS live_inventory_value FROM inventory_items WHERE is_archived = FALSE",
  );
  const liveInventoryValue = round2(invRow?.live_inventory_value);

  const [[[unconfirmedCashRow]], [[unconfirmedOrdRow]]] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(jel.debit - jel.credit), 0.00) AS unconfirmed_counter_cash
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
         JOIN orders o ON o.id = je.order_id
        WHERE coa.account_code = '1010'
          AND o.payment_status = 'Paid'
          AND o.order_status <> 'Cancelled'
          AND o.owner_confirmed_at IS NULL`,
    ),
    pool.query(
      `SELECT COUNT(*) AS unconfirmed_orders_count,
              COALESCE(SUM(o.total), 0.00) AS unconfirmed_sales_total
         FROM orders o
        WHERE o.payment_status = 'Paid'
          AND o.order_status <> 'Cancelled'
          AND o.owner_confirmed_at IS NULL`,
    ),
  ]);

  const bs = summarizeBalanceSheetAccounts(accounts);
  const cashDrawer = round2(bs.accountMap.get("1010") || 0.00);
  const unconfirmedCounterCash = round2(Math.max(0, Number(unconfirmedCashRow?.unconfirmed_counter_cash || 0)));
  const confirmedCashDrawer = round2(cashDrawer - unconfirmedCounterCash);
  const unconfirmedOrdersCount = Number(unconfirmedOrdRow?.unconfirmed_orders_count || 0);
  const unconfirmedSalesTotal = round2(unconfirmedOrdRow?.unconfirmed_sales_total || 0);
  const gcash = bs.accountMap.get("1020") || 0.00;
  const bank = bs.accountMap.get("1030") || 0.00;
  const reserve = bs.accountMap.get("1040") || 0.00;
  const nonCurrentEquipment = bs.netEquipment;
  const ledgerInventoryValue = round2(bs.accountMap.get("1050") || 0.00);
  const inventoryValuationVariance = round2(liveInventoryValue - ledgerInventoryValue);

  const totalConfirmedMoney = round2(confirmedCashDrawer + gcash + bank + reserve);
  const totalLiquidAssets = totalConfirmedMoney;
  const glTotalLiquidAssets = round2(cashDrawer + gcash + bank + reserve);
  const totalStoreAssets = round2(totalLiquidAssets + liveInventoryValue + nonCurrentEquipment);
  const totalLiabilities = bs.totalLiabilities;
  const ownerCapital = bs.ownerCapital;
  const ownerDrawings = bs.ownerDrawings;

  let pnlSource = accounts;
  if (from || to) {
    const conditions = ["coa.is_active = TRUE"];
    const params = [];
    if (from) {
      conditions.push("je.entry_date >= ?");
      params.push(`${from} 00:00:00`);
    }
    if (to) {
      conditions.push("je.entry_date <= ?");
      params.push(`${to} 23:59:59`);
    }
    const [periodLines] = await pool.query(
      `SELECT coa.account_code,
              coa.account_name,
              coa.account_category,
              coa.normal_balance,
              coa.report_section,
              coa.expense_group,
              COALESCE(SUM(jel.debit), 0.00) AS total_debit,
              COALESCE(SUM(jel.credit), 0.00) AS total_credit
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE ${conditions.join(" AND ")}
        GROUP BY coa.account_code, coa.account_name, coa.account_category, coa.normal_balance, coa.report_section, coa.expense_group`,
      params,
    );
    pnlSource = periodLines;
  }

  // Voids that cross the period edge, so the slip can explain them (the books are not changed):
  //  - earlier: sold BEFORE the period, voided INSIDE it. Makes this period's sales look negative.
  //  - later:   sold INSIDE the period, voided AFTER it. This period still shows the full sale.
  const findCrossPeriodVoids = async (conditions, params) => {
    const [voidRows] = await pool.query(
      `SELECT o.id AS order_id, o.order_number, o.order_status, o.created_at, o.voided_at, o.void_reason,
              COALESCE(SUM(CASE WHEN coa.report_section IN ('revenue', 'contra_revenue') THEN jel.debit - jel.credit END), 0.00) AS sales_reversed,
              COALESCE(SUM(CASE WHEN coa.report_section = 'cogs' THEN jel.credit - jel.debit END), 0.00) AS cogs_reversed
         FROM journal_entries je
         JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
         JOIN orders o ON o.id = je.order_id
        WHERE je.is_reversal = 1 AND je.order_id IS NOT NULL AND ${conditions.join(" AND ")}
        GROUP BY o.id, o.order_number, o.order_status, o.created_at, o.voided_at, o.void_reason
       HAVING sales_reversed <> 0 OR cogs_reversed <> 0
        ORDER BY MAX(je.entry_date) DESC, o.id DESC`,
      params,
    );
    return voidRows.map((r) => ({
      orderNumber: r.order_number,
      status: r.order_status,
      orderedAt: r.created_at,
      voidedAt: r.voided_at,
      reason: r.void_reason || null,
      salesReversed: round2(r.sales_reversed),
      cogsReversed: round2(r.cogs_reversed),
    }));
  };

  let voidedFromEarlierDays = [];
  let voidedLater = [];
  if (from) {
    const conditions = ["orig.entry_date < ?", "je.entry_date >= ?"];
    const params = [`${from} 00:00:00`, `${from} 00:00:00`];
    if (to) {
      conditions.push("je.entry_date <= ?");
      params.push(`${to} 23:59:59`);
    }
    voidedFromEarlierDays = await findCrossPeriodVoids(conditions, params);
  }
  if (to) {
    const conditions = ["orig.entry_date <= ?", "je.entry_date > ?"];
    const params = [`${to} 23:59:59`, `${to} 23:59:59`];
    if (from) {
      conditions.push("orig.entry_date >= ?");
      params.push(`${from} 00:00:00`);
    }
    voidedLater = await findCrossPeriodVoids(conditions, params);
  }

  const allTimePnl = summarizeIncomeStatementLines(accounts, { clampSections: false });
  const pnl = (from || to) ? summarizeIncomeStatementLines(pnlSource, { clampSections: false }) : allTimePnl;
  const netSalesRevenue = pnl.netSales;
  const totalCogsAndExpenses = round2(pnl.cogs + pnl.totalOperatingExpenses + pnl.depreciation + pnl.tax);
  const netProfitAfterSale = pnl.netIncome;
  const baseCapitalMoney = round2(totalStoreAssets - allTimePnl.netIncome);
  const netEquityCapital = round2(ownerCapital - ownerDrawings);

  // What the owner can take out without spending money that is already owed: the profit for the
  // chosen dates (after every expense), but never more than confirmed money minus unpaid bills,
  // payroll owed and VAT owed.
  const safeToWithdraw = round2(Math.max(0, Math.min(pnl.netIncome, totalConfirmedMoney - totalLiabilities)));

  // A real check behind the "matches your records" badge, instead of a fixed label:
  //   1. every journal entry balances (debits = credits)
  //   2. stock value in the books (1050) equals the Inventory page, within ₱1
  const [[unbalancedRow]] = await pool.query(
    `SELECT COUNT(*) AS n FROM (
       SELECT journal_entry_id FROM journal_entry_lines
        GROUP BY journal_entry_id HAVING ABS(SUM(debit) - SUM(credit)) > 0.004
     ) t`,
  );
  const unbalancedEntries = Number(unbalancedRow?.n || 0);
  // Stock held by unpaid GCash QR orders has left the shelf but is not booked until payment.
  const [[heldRow]] = await pool.query(
    `SELECT COALESCE(SUM(oic.line_cost), 0) AS held
       FROM order_inventory_consumptions oic
       JOIN orders o ON o.id = oic.order_id
      WHERE o.payment_status = 'Unpaid' AND o.order_status <> 'Cancelled' AND oic.reversed_at IS NULL`,
  );
  const heldByUnpaidOrders = round2(heldRow?.held);
  const unexplainedStockGap = round2(inventoryValuationVariance + heldByUnpaidOrders);
  const recordsIssues = [];
  if (unbalancedEntries > 0) {
    recordsIssues.push(`${unbalancedEntries} journal entr${unbalancedEntries === 1 ? "y does" : "ies do"} not balance`);
  }
  if (Math.abs(unexplainedStockGap) >= 1) {
    recordsIssues.push(`stock value in the books is ₱${Math.abs(unexplainedStockGap).toFixed(2)} ${unexplainedStockGap > 0 ? "below" : "above"} the Inventory page`);
  }
  const recordsCheck = { ok: recordsIssues.length === 0, issues: recordsIssues };

  return {
    accounts: accounts.map((a) => ({
      id: Number(a.id),
      accountCode: a.account_code,
      accountName: a.account_name,
      category: a.account_category,
      normalBalance: a.normal_balance,
      reportSection: a.report_section,
      expenseGroup: a.expense_group || null,
      balance: round2(a.current_balance),
    })),
    summary: {
      cashDrawer,
      unconfirmedCounterCash,
      confirmedCashDrawer,
      unconfirmedOrdersCount,
      unconfirmedSalesTotal,
      gcash,
      bank,
      reserve,
      totalConfirmedMoney,
      totalLiquidAssets,
      glTotalLiquidAssets,
      liveInventoryValue,
      ledgerInventoryValue,
      inventoryValuationVariance,
      nonCurrentEquipment,
      totalStoreAssets,
      totalLiabilities,
      ownerCapital,
      ownerDrawings,
      netEquityCapital,
      allTimeNetProfit: allTimePnl.netIncome,
      baseCapitalMoney,
      netProfitAfterSale,
      netSalesRevenue,
      voidedFromEarlierDays,
      voidedLater,
      cogs: pnl.cogs,
      operatingExpenses: pnl.totalOperatingExpenses,
      totalOperatingExpenses: pnl.totalOperatingExpenses,
      depreciation: pnl.depreciation,
      tax: pnl.tax,
      // Bottom line: Gross Profit − Operating Expenses − Depreciation − Income Tax.
      netIncome: pnl.netIncome,
      customerSalesCogs: pnl.customerSalesCogs,
      foodSpoilageCogs: pnl.foodSpoilageCogs,
      inventoryShrinkage: pnl.inventoryShrinkage,
      wasteCost: pnl.foodSpoilageCogs,
      grossProfit: pnl.grossProfit,
      grossMarginPercent: pnl.grossMarginPercent,
      totalCogsAndExpenses,
      safeToWithdraw,
      recordsCheck,
      periodRange: {
        from: from || null,
        to: to || null,
      },
    },
  };
}

export async function getProfitAndLossReport(rawFrom, rawTo) {
  const { from, to } = assertValidDateRange(rawFrom, rawTo);
  const conditions = [];
  const params = [];

  if (from) {
    conditions.push("je.entry_date >= ?");
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    conditions.push("je.entry_date <= ?");
    params.push(`${to} 23:59:59`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const [lines] = await pool.query(
    `SELECT coa.account_code,
            coa.account_name,
            coa.account_category,
            coa.normal_balance,
            coa.report_section,
            coa.expense_group,
            COALESCE(SUM(jel.debit), 0.00) AS total_debit,
            COALESCE(SUM(jel.credit), 0.00) AS total_credit
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       ${whereClause}
      GROUP BY coa.account_code, coa.account_name, coa.account_category, coa.normal_balance, coa.report_section, coa.expense_group`,
    params,
  );

  const pnl = summarizeIncomeStatementLines(lines, { clampSections: false });

  return {
    grossSales: pnl.grossSales,
    discounts: pnl.discounts,
    netSales: pnl.netSales,
    customerSalesCogs: pnl.customerSalesCogs,
    foodSpoilageCogs: pnl.foodSpoilageCogs,
    inventoryShrinkage: pnl.inventoryShrinkage,
    wasteCost: pnl.foodSpoilageCogs,
    cogs: pnl.cogs,
    grossProfit: pnl.grossProfit,
    grossMarginPercent: pnl.grossMarginPercent,
    operatingExpenses: pnl.operatingExpenses,
    totalOperatingExpenses: pnl.totalOperatingExpenses,
    depreciation: pnl.depreciation,
    tax: pnl.tax,
    ebitdaOperatingIncome: pnl.ebitdaOperatingIncome,
    netIncomeBeforeTax: pnl.netIncomeBeforeTax,
    // Bottom line: Gross Profit − Operating Expenses − Depreciation − Income Tax.
    netIncome: pnl.netIncome,
    accountingNetIncome: pnl.netIncome,
    netOperatingProfit: pnl.netOperatingProfit,
    // USAR layout (Phase 3B O3.7): Labor → Prime cost → Controllable → Occupancy.
    usarGroups: pnl.usarGroups,
    laborCost: pnl.laborCost,
    laborPercent: pnl.laborPercent,
    primeCost: pnl.primeCost,
    primeCostPercent: pnl.primeCostPercent,
    controllableExpenses: pnl.controllableExpenses,
    controllableIncome: pnl.controllableIncome,
    controllableIncomePercent: pnl.controllableIncomePercent,
    utilitiesCost: pnl.utilitiesCost,
    utilitiesPercent: pnl.utilitiesPercent,
    totalOccupancy: pnl.totalOccupancy,
    occupancyPercent: pnl.occupancyPercent,
    restaurantOperatingIncome: pnl.restaurantOperatingIncome,
  };
}

export async function getCashFlowReport(rawFrom, rawTo) {
  const { from, to } = assertValidDateRange(rawFrom, rawTo);
  const conditions = [
    `EXISTS (
      SELECT 1
        FROM journal_entry_lines jel_liq
        JOIN chart_of_accounts coa_liq ON coa_liq.id = jel_liq.account_id
       WHERE jel_liq.journal_entry_id = je.id
         AND coa_liq.account_code IN ('1010', '1020', '1030', '1040')
    )`,
  ];
  const params = [];

  if (from) {
    conditions.push("je.entry_date >= ?");
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    conditions.push("je.entry_date <= ?");
    params.push(`${to} 23:59:59`);
  }
  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  const [[aggRow]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type IN ('capital_injection', 'opening_balance') THEN 0
         WHEN e.effective_type = 'owner_withdrawal' THEN 0
         WHEN e.effective_type = 'sales_revenue' THEN e.liquid_net
         ELSE 0
       END), 0.00) AS cash_sales_inflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type IN ('capital_injection', 'opening_balance', 'owner_withdrawal', 'sales_revenue') THEN 0
         WHEN e.effective_type = 'operating_expense' THEN -e.liquid_net
         WHEN e.effective_type = 'ap_settlement'
          AND COALESCE(e.payable_bill_category, '') NOT IN ('inventory_restock', 'income_tax')
          AND NOT (e.payable_bill_category IS NULL AND e.has_2030 = 1)
          AND NOT (e.payable_bill_category IS NULL AND e.has_2020 = 1) THEN -e.liquid_net
         ELSE 0
       END), 0.00) AS opex_cash_outflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type = 'inventory_restock' THEN -e.liquid_net
         WHEN e.effective_type = 'ap_settlement' AND e.payable_bill_category = 'inventory_restock' THEN -e.liquid_net
         ELSE 0
       END), 0.00) AS restock_cash_outflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type = 'ap_settlement' AND (e.has_2040 = 1 OR e.has_2045 = 1) THEN -e.liquid_net
         ELSE 0
       END), 0.00) AS payroll_cash_outflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type = 'income_tax' THEN -e.liquid_net
         WHEN e.effective_type = 'ap_settlement' AND (e.payable_bill_category = 'income_tax' OR (e.payable_bill_category IS NULL AND (e.has_2030 = 1 OR e.has_2020 = 1))) THEN -e.liquid_net
         WHEN e.effective_type NOT IN ('capital_injection', 'opening_balance', 'owner_withdrawal', 'sales_revenue', 'operating_expense', 'inventory_restock', 'ap_settlement')
          AND NOT (e.has_3010 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0)
          AND NOT (e.has_3020 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0)
          AND (e.has_2030 = 1 OR e.has_6310 = 1) AND e.has_4010 = 0 AND e.has_5010 = 0 THEN -e.liquid_net
         ELSE 0
       END), 0.00) AS tax_cash_outflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type IN ('capital_injection', 'opening_balance', 'owner_withdrawal', 'sales_revenue', 'operating_expense', 'inventory_restock', 'income_tax', 'ap_settlement') THEN 0
         WHEN e.has_3010 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0 THEN 0
         WHEN e.has_3020 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0 THEN 0
         WHEN (e.has_2030 = 1 OR e.has_6310 = 1) AND e.has_4010 = 0 AND e.has_5010 = 0 THEN 0
         ELSE e.liquid_net
       END), 0.00) AS other_operating_cash_net,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN e.liquid_net
         ELSE 0
       END), 0.00) AS investing_net,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type IN ('capital_injection', 'opening_balance') THEN e.liquid_net
         WHEN e.effective_type NOT IN ('owner_withdrawal', 'sales_revenue', 'operating_expense', 'inventory_restock', 'income_tax', 'ap_settlement')
          AND e.has_3010 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0 THEN e.liquid_net
         ELSE 0
       END), 0.00) AS capital_inflow,
       COALESCE(SUM(CASE
         WHEN e.effective_type <> 'opening_balance' AND e.has_1510 = 1 AND e.has_1050 = 0 AND e.has_3010 = 0 AND e.has_3020 = 0 THEN 0
         WHEN e.effective_type IN ('capital_injection', 'opening_balance') THEN 0
         WHEN e.effective_type = 'owner_withdrawal' THEN -e.liquid_net
         WHEN e.effective_type NOT IN ('sales_revenue', 'operating_expense', 'inventory_restock', 'income_tax', 'ap_settlement')
          AND NOT (e.has_3010 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0)
          AND e.has_3020 = 1 AND e.has_1050 = 0 AND e.has_4010 = 0 AND e.has_5010 = 0 THEN -e.liquid_net
         ELSE 0
       END), 0.00) AS drawing_outflow
     FROM (
       SELECT je.id AS entry_id,
              CASE
                WHEN je.entry_type = 'void_reversal' AND parent_je.entry_type IS NOT NULL THEN parent_je.entry_type
                ELSE je.entry_type
              END AS effective_type,
              fp.bill_category AS payable_bill_category,
              ROUND(SUM(CASE WHEN coa.account_code IN ('1010', '1020', '1030', '1040') THEN jel.debit - jel.credit ELSE 0 END), 2) AS liquid_net,
              MAX(CASE WHEN coa.account_code = '1510' THEN 1 ELSE 0 END) AS has_1510,
              MAX(CASE WHEN coa.account_code = '1050' THEN 1 ELSE 0 END) AS has_1050,
              MAX(CASE WHEN coa.account_code = '3010' THEN 1 ELSE 0 END) AS has_3010,
              MAX(CASE WHEN coa.account_code = '3020' THEN 1 ELSE 0 END) AS has_3020,
              MAX(CASE WHEN coa.account_code = '4010' THEN 1 ELSE 0 END) AS has_4010,
              MAX(CASE WHEN coa.account_code = '5010' THEN 1 ELSE 0 END) AS has_5010,
              MAX(CASE WHEN coa.account_code = '2020' THEN 1 ELSE 0 END) AS has_2020,
              MAX(CASE WHEN coa.account_code = '2030' THEN 1 ELSE 0 END) AS has_2030,
              MAX(CASE WHEN coa.account_code = '2040' THEN 1 ELSE 0 END) AS has_2040,
              MAX(CASE WHEN coa.account_code = '2045' THEN 1 ELSE 0 END) AS has_2045,
              MAX(CASE WHEN coa.account_code = '6310' THEN 1 ELSE 0 END) AS has_6310
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
         LEFT JOIN journal_entries parent_je ON parent_je.id = je.reverses_entry_id
         LEFT JOIN financial_payables fp ON fp.id = COALESCE(je.payable_id, parent_je.payable_id)
         ${whereClause}
        GROUP BY je.id, effective_type, fp.bill_category
       HAVING ABS(liquid_net) >= 0.005
     ) e`,
    params,
  );

  const cashSalesInflow = round2(aggRow?.cash_sales_inflow || 0);
  const opexCashOutflow = round2(aggRow?.opex_cash_outflow || 0);
  const restockCashOutflow = round2(aggRow?.restock_cash_outflow || 0);
  const taxCashOutflow = round2(aggRow?.tax_cash_outflow || 0);
  // Staff net pay and 13th month paid out (Dr 2040 / 2045). Already inside opexCashOutflow; shown
  // as its own line so the owner sees how much of the operating outflow was payroll.
  const payrollCashOutflow = round2(aggRow?.payroll_cash_outflow || 0);
  const otherOperatingCashNet = round2(aggRow?.other_operating_cash_net || 0);
  const investingNet = round2(aggRow?.investing_net || 0);
  const capitalInflow = round2(aggRow?.capital_inflow || 0);
  const drawingOutflow = round2(aggRow?.drawing_outflow || 0);

  const operatingCashFlow = round2(
    cashSalesInflow + otherOperatingCashNet - (opexCashOutflow + restockCashOutflow + taxCashOutflow),
  );
  const equipmentPurchased = round2(-investingNet);
  const investingCashFlow = round2(investingNet);
  const financingCashFlow = round2(capitalInflow - drawingOutflow);
  const netCashFlow = round2(operatingCashFlow + investingCashFlow + financingCashFlow);

  return {
    operatingActivities: {
      cashSalesInflow: round2(cashSalesInflow),
      otherOperatingCashNet: round2(otherOperatingCashNet),
      opexCashOutflow: round2(opexCashOutflow),
      payrollCashOutflow,
      restockCashOutflow: round2(restockCashOutflow),
      taxCashOutflow: round2(taxCashOutflow),
      netOperatingCashFlow: operatingCashFlow,
    },
    investingActivities: {
      equipmentPurchased,
      netInvestingCashFlow: investingCashFlow,
    },
    financingActivities: {
      capitalInjected: round2(capitalInflow),
      drawingsWithdrawn: round2(drawingOutflow),
      netFinancingCashFlow: financingCashFlow,
    },
    netCashFlow,
  };
}

export async function getDailyReconciliationReport({ from: rawFrom, to: rawTo, page, limit } = {}) {
  const { from, to } = assertValidDateRange(rawFrom, rawTo);
  const numPage = parseBoundedPositiveInt(page, 1, 1, 100_000, "Page");
  const numLimit = parseBoundedPositiveInt(limit, 25, 1, 100, "Limit");
  const offset = (numPage - 1) * numLimit;

  const conditions = [];
  const params = [];

  if (from) {
    conditions.push("snap.business_date >= ?");
    params.push(from);
  }
  if (to) {
    conditions.push("snap.business_date <= ?");
    params.push(to);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM store_daily_asset_snapshots snap ${whereClause}`,
    params,
  );

  const [rows] = await pool.query(
    `SELECT snap.*,
            DATE_FORMAT(snap.business_date, '%Y-%m-%d') AS business_date_formatted,
            COALESCE(u1.display_name, u1.username) AS opened_by_name,
            COALESCE(u2.display_name, u2.username) AS closed_by_name,
            -- The snapshot's own drawer_variance is a copy taken when a shift closes, so it goes stale if a closed
            -- shift is corrected afterwards. Read the real figure from the shifts, using the same day window the
            -- close step uses, and keep the saved copy only for days with no closed shift.
            (SELECT SUM(cs.variance)
               FROM cashier_sessions cs
              WHERE cs.status = 'closed'
                AND cs.opened_at >= snap.business_date
                AND cs.opened_at < snap.business_date + INTERVAL 1 DAY) AS live_drawer_variance
       FROM store_daily_asset_snapshots snap
       LEFT JOIN users u1 ON u1.id = snap.opened_by
       LEFT JOIN users u2 ON u2.id = snap.closed_by
       ${whereClause}
      ORDER BY snap.business_date DESC
      LIMIT ? OFFSET ?`,
    [...params, numLimit, offset],
  );

  return {
    items: rows.map((r) => ({
      id: Number(r.id),
      businessDate: r.business_date_formatted || formatDbDateOnly(r.business_date),
      status: r.status,
      openingLiquidAssets: round2(r.opening_liquid_assets),
      openingInventoryValue: round2(r.opening_inventory_value),
      openingNonCurrentAssets: round2(r.opening_non_current_assets),
      openingTotalAssets: round2(r.opening_total_assets),
      closingLiquidAssets: r.closing_liquid_assets != null ? round2(r.closing_liquid_assets) : null,
      closingInventoryValue: r.closing_inventory_value != null ? round2(r.closing_inventory_value) : null,
      closingNonCurrentAssets: r.closing_non_current_assets != null ? round2(r.closing_non_current_assets) : null,
      closingTotalAssets: r.closing_total_assets != null ? round2(r.closing_total_assets) : null,
      grossSales: round2(r.gross_sales),
      discountsGranted: round2(r.discounts_granted),
      netSales: round2(r.net_sales),
      cogsConsumed: round2(r.cogs_consumed),
      grossProfit: round2(r.gross_profit),
      operatingExpenses: round2(r.operating_expenses),
      netOperatingProfit: round2(r.net_operating_profit),
      capitalInjections: round2(r.capital_injections),
      ownerWithdrawals: round2(r.owner_withdrawals),
      drawerVariance: round2(r.live_drawer_variance ?? r.drawer_variance),
      spoilageShrinkage: round2(r.spoilage_shrinkage),
      netAssetDelta: r.net_asset_delta != null ? round2(r.net_asset_delta) : null,
      openedByName: r.opened_by_name,
      closedByName: r.closed_by_name,
    })),
    total: Number(countRow?.total || 0),
    page: numPage,
    limit: numLimit,
  };
}

// Same shape as ACTIVE_COA_VIEW_SQL, but only counting journal lines dated up to the end of `asOf`.
const ACCOUNTS_AS_OF_SQL = `
  SELECT coa.id,
         coa.account_code,
         coa.account_name,
         coa.account_category,
         coa.normal_balance,
         coa.report_section,
         coa.expense_group,
         COALESCE(SUM(jel.debit), 0.00) AS total_debits,
         COALESCE(SUM(jel.credit), 0.00) AS total_credits,
         CASE WHEN coa.normal_balance = 'debit'
              THEN COALESCE(SUM(jel.debit), 0.00) - COALESCE(SUM(jel.credit), 0.00)
              ELSE COALESCE(SUM(jel.credit), 0.00) - COALESCE(SUM(jel.debit), 0.00)
         END AS current_balance
    FROM chart_of_accounts coa
    LEFT JOIN (
         SELECT l.account_id, l.debit, l.credit
           FROM journal_entry_lines l
           JOIN journal_entries e ON e.id = l.journal_entry_id
          WHERE e.entry_date < ?
    ) jel ON jel.account_id = coa.id
   WHERE coa.is_active = TRUE
   GROUP BY coa.id, coa.account_code, coa.account_name, coa.account_category, coa.normal_balance,
            coa.report_section, coa.expense_group
   ORDER BY coa.account_code ASC`;

/** YYYY-MM-DD of the day after `day` (YYYY-MM-DD). */
export function nextDateOnly(day) {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/**
 * The store's asset totals from the books, counting only journal lines dated before `endExclusive`
 * ('YYYY-MM-DD HH:MM:SS', Manila): cash/GCash/bank/reserve, stock (1050) and net equipment.
 * Used for a past day's opening or closing value, so later postings never leak into it.
 */
export async function getAssetTotalsAsOf(executor, endExclusive) {
  const [rows] = await executor.query(
    `SELECT coa.account_code, COALESCE(SUM(jel.debit - jel.credit), 0.00) AS net
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.account_code IN ('1010', '1020', '1030', '1040', '1050', '1510', '1520')
        AND je.entry_date < ?
      GROUP BY coa.account_code`,
    [endExclusive],
  );
  const net = new Map(rows.map((row) => [String(row.account_code), Number(row.net || 0)]));
  const pick = (code) => net.get(code) || 0;
  const liquid = round2(pick("1010") + pick("1020") + pick("1030") + pick("1040"));
  const inventory = round2(pick("1050"));
  // 1520 (accumulated depreciation) is credit-normal, so its debit-minus-credit is already negative.
  const equipment = round2(pick("1510") + pick("1520"));
  return { liquid, inventory, equipment, total: round2(liquid + inventory + equipment) };
}

/**
 * Balance sheet today (no `asOf`) or at the end of a past Manila day (`asOf` = YYYY-MM-DD).
 * The live stock-count comparison only exists for today, so it is left out of past dates.
 */
export async function getBalanceSheetReport(asOf = null) {
  const today = getManilaDateString();
  const cleanAsOf = asOf ? String(asOf).trim() : "";
  if (cleanAsOf && !isValidIsoDateOnly(cleanAsOf)) {
    throw httpError(400, "Invalid 'asOf' date. Expected YYYY-MM-DD.");
  }
  if (cleanAsOf && cleanAsOf > today) {
    throw httpError(400, "The 'asOf' date cannot be in the future.");
  }
  const isHistoric = Boolean(cleanAsOf) && cleanAsOf < today;
  let accounts;
  if (isHistoric) {
    const nextDay = new Date(`${cleanAsOf}T00:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    [accounts] = await pool.query(ACCOUNTS_AS_OF_SQL, [`${nextDay.toISOString().slice(0, 10)} 00:00:00`]);
  } else {
    [accounts] = await pool.query(ACTIVE_COA_VIEW_SQL);
  }
  let liveInventoryValue = null;
  if (!isHistoric) {
    const [[invRow]] = await pool.query(
      "SELECT COALESCE(SUM(quantity * unit_cost), 0.00) AS live_inventory_value FROM inventory_items WHERE is_archived = FALSE",
    );
    liveInventoryValue = round2(invRow?.live_inventory_value);
  }

  const bs = summarizeBalanceSheetAccounts(accounts);
  const ledgerInventoryValue = bs.accountMap.get("1050") || 0.00;
  const inventoryValuationVariance = liveInventoryValue == null ? null : round2(liveInventoryValue - ledgerInventoryValue);

  const retainedEarnings = summarizeIncomeStatementLines(accounts, { clampSections: false }).netIncome;
  const totalEquity = round2(bs.ownerCapital - bs.ownerDrawings + retainedEarnings);
  const balanceDifference = round2(bs.totalAssets - (bs.totalLiabilities + totalEquity));
  const isBalanced = Math.abs(balanceDifference) < 0.005;

  return {
    asOfDate: isHistoric ? cleanAsOf : today,
    isHistoric,
    assets: {
      current: bs.currentAssets,
      nonCurrent: bs.nonCurrentAssets,
      grossEquipment: bs.grossEquipment,
      accumulatedDepreciation: bs.accumulatedDepreciation,
      netEquipment: bs.netEquipment,
      totalAssets: bs.totalAssets,
    },
    grossEquipment: bs.grossEquipment,
    accumulatedDepreciation: bs.accumulatedDepreciation,
    netEquipment: bs.netEquipment,
    totalAssets: bs.totalAssets,
    ledgerInventoryValue,
    liveInventoryValue,
    inventoryValuationVariance,
    liabilities: {
      current: bs.currentLiabilities,
      totalLiabilities: bs.totalLiabilities,
    },
    totalLiabilities: bs.totalLiabilities,
    equity: {
      capital: bs.ownerCapital,
      ownerCapital: bs.ownerCapital,
      drawings: bs.ownerDrawings,
      ownerDrawings: bs.ownerDrawings,
      retainedEarnings,
      totalEquity,
    },
    totalEquity,
    balanceDifference,
    isBalanced,
  };
}
