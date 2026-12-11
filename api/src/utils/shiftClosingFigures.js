import { round2 } from "./ledgerService.js";

const LIQUID_CODES = ["1010", "1020", "1030", "1040"];

/**
 * True when a shift is being closed on a later Manila day than the day it opened.
 * (Both are YYYY-MM-DD strings, so a plain string comparison is correct.)
 */
export function isLateClose(businessDate, today) {
  return Boolean(businessDate) && Boolean(today) && String(businessDate) < String(today);
}

/**
 * Stock value at an earlier moment, from the stock on the shelf now and the movements recorded since.
 * `items` are { id, quantity, unit_cost }; `laterChanges` maps item id -> net quantity change after that moment.
 * Never counts a negative quantity, and uses the current unit cost.
 */
export function stockValueAsOf(items, laterChanges) {
  let total = 0;
  for (const item of items) {
    const later = Number(laterChanges.get(Number(item.id)) || 0);
    const qty = Math.max(0, Number(item.quantity) - later);
    total += qty * Number(item.unit_cost);
  }
  return round2(total);
}

/** Sum cash/equipment from raw per-account (debit - credit) balances. 1520 is a contra account, so it is already negative here. */
export function figuresFromLedgerBalances(balances) {
  const get = (code) => Number(balances.get(code) || 0);
  return {
    liquid: round2(LIQUID_CODES.reduce((sum, code) => sum + get(code), 0)),
    equipment: round2(get("1510") + get("1520")),
  };
}

/**
 * Cash, equipment and stock as the books and the shelf stood at the END of a past Manila day.
 * Used when a shift is closed on a later day, so its closing figures describe its own day and not the day
 * somebody finally pressed "Close". The app stores times as Manila wall-clock (session time_zone +08:00),
 * so no offset is applied here.
 */
export async function assetsAsOfEndOfDay(connection, day) {
  const endOfDay = `${day} 23:59:59`;
  const [balanceRows] = await connection.query(
    `SELECT coa.account_code AS code, COALESCE(SUM(jel.debit - jel.credit), 0) AS bal
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.account_code IN ('1010','1020','1030','1040','1510','1520')
        AND je.entry_date <= ?
      GROUP BY coa.account_code`,
    [endOfDay],
  );
  const { liquid, equipment } = figuresFromLedgerBalances(new Map(balanceRows.map((r) => [r.code, Number(r.bal)])));

  const [items] = await connection.query(
    "SELECT id, quantity, unit_cost FROM inventory_items WHERE is_archived = FALSE",
  );
  const [laterRows] = await connection.query(
    `SELECT inventory_item_id AS item_id, COALESCE(SUM(quantity_change), 0) AS change_qty
       FROM inventory_movements WHERE created_at > ? GROUP BY inventory_item_id`,
    [endOfDay],
  );
  const inventory = stockValueAsOf(items, new Map(laterRows.map((r) => [Number(r.item_id), Number(r.change_qty)])));
  return { liquid, equipment, inventory };
}
