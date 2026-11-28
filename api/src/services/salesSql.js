// SQL shared by the live sales reports and the daily sales facts (migration 058). A closed day's
// facts are computed with exactly the expressions the live reports run, so the two cannot drift.
// Pure strings and builders: no database access here.

/** An order that counts as a sale (unaliased `orders` columns). */
const PAID_SALE = "payment_status = 'Paid' AND order_status <> 'Cancelled'";
const VOIDED = "order_status = 'Cancelled'";
const PENDING = "order_status = 'Pending'";
const CASH = "payment_method = 'Cash'";

export const LINE_COGS_EXPR = `
  COALESCE(
    NULLIF(oic_sum.consumption_cost, 0),
    oi.quantity * COALESCE(NULLIF(oi.unit_cost_snapshot, 0), NULLIF(mp.cost_price, 0), 0)
  )
`;

export const UNCOSTED_CASE_EXPR = `
  COALESCE(oic_sum.uncosted_ingredient_count, 0) > 0
  OR (
    COALESCE(oic_sum.consumption_cost, 0) <= 0
    AND COALESCE(oi.unit_cost_snapshot, 0) <= 0
    AND COALESCE(mp.cost_price, 0) <= 0
  )
`;

/** The column list every product-report row has, in order (the facts read relies on it). */
export const PRODUCT_GROUP_COLUMNS = [
  "product_id", "product_name_snapshot", "size_label", "category_name",
  "orders_count", "units_sold", "sales", "addon_sales", "cogs", "recipe_cogs", "addon_cogs", "uncosted_units",
];

/**
 * The product report's grouped query: one row per product line (product, name, size, category).
 * whereSql is a full WHERE clause over `oi` (order_items) and `o` (orders).
 * grain: also group by staff member, payment method and order type (how the facts store a day).
 */
export function productGroupedSql(whereSql, { grain = false } = {}) {
  const grainSelect = grain
    ? `,
           COALESCE(o.paid_by, o.created_by) AS staff_id,
           o.payment_method,
           o.order_type`
    : "";
  const grainGroup = grain ? ", COALESCE(o.paid_by, o.created_by), o.payment_method, o.order_type" : "";
  return `
    SELECT oi.product_id,
           oi.product_name_snapshot,
           COALESCE(oi.size_label, 'Regular') AS size_label,
           COALESCE(oi.category_name_snapshot, 'Menu item') AS category_name,
           COUNT(DISTINCT oi.order_id) AS orders_count,
           COALESCE(SUM(oi.quantity), 0) AS units_sold,
           COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS sales,
           COALESCE(SUM(oi.quantity * COALESCE(oia_sum.addons_unit_total, 0)), 0) AS addon_sales,
           COALESCE(SUM(${LINE_COGS_EXPR}), 0) AS cogs,
           COALESCE(SUM(COALESCE(oic_sum.recipe_cost, 0)), 0) AS recipe_cogs,
           COALESCE(SUM(COALESCE(oic_sum.addon_cost, 0)), 0) AS addon_cogs,
           COALESCE(SUM(CASE WHEN ${UNCOSTED_CASE_EXPR} THEN oi.quantity ELSE 0 END), 0) AS uncosted_units${grainSelect}
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN menu_products mp ON mp.id = oi.product_id
      LEFT JOIN (
        SELECT order_item_id,
               SUM(line_cost) AS consumption_cost,
               SUM(CASE WHEN source = 'recipe' THEN line_cost ELSE 0 END) AS recipe_cost,
               SUM(CASE WHEN source = 'addon' THEN line_cost ELSE 0 END) AS addon_cost,
               SUM(CASE WHEN COALESCE(unit_cost_snapshot, 0) <= 0 THEN 1 ELSE 0 END) AS uncosted_ingredient_count
          FROM order_inventory_consumptions
         WHERE order_item_id IS NOT NULL AND reversed_at IS NULL
         GROUP BY order_item_id
      ) oic_sum ON oic_sum.order_item_id = oi.id
      LEFT JOIN (
        SELECT order_item_id, SUM(addon_price_snapshot) AS addons_unit_total
          FROM order_item_addons
         GROUP BY order_item_id
      ) oia_sum ON oia_sum.order_item_id = oi.id
     ${whereSql}
     GROUP BY oi.product_id, oi.product_name_snapshot, COALESCE(oi.size_label, 'Regular'), COALESCE(oi.category_name_snapshot, 'Menu item')${grainGroup}
  `;
}

/** WHERE clause of the product report's base filter: paid, not voided sales (aliases oi, o). */
export const PRODUCT_SALE_CONDITIONS = ["o.payment_status = 'Paid'", "o.order_status <> 'Cancelled'"];

/**
 * The summary tiles' order-level sums. Placeholders: 4 pairs of today's bounds, then whatever
 * `where` (a condition on `orders` columns, optional) needs.
 */
export function summaryOrdersSql(where = "") {
  return `SELECT
       COALESCE(SUM(CASE WHEN ${PAID_SALE} THEN total ELSE 0 END), 0) AS all_time_sales,
       COALESCE(SUM(CASE WHEN ${PAID_SALE} AND created_at BETWEEN ? AND ? THEN total ELSE 0 END), 0) AS today_sales,
       COALESCE(SUM(CASE WHEN ${PAID_SALE} THEN 1 ELSE 0 END), 0) AS all_time_paid_orders,
       COALESCE(SUM(CASE WHEN ${PAID_SALE} AND created_at BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS today_paid_orders,
       COALESCE(SUM(CASE WHEN ${PENDING} THEN 1 ELSE 0 END), 0) AS pending_orders,
       COALESCE(SUM(CASE WHEN ${VOIDED} THEN 1 ELSE 0 END), 0) AS all_time_voided_orders,
       COALESCE(SUM(CASE WHEN ${VOIDED} AND created_at BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS today_voided_orders,
       COALESCE(SUM(CASE WHEN ${PAID_SALE} AND ${CASH} AND created_at BETWEEN ? AND ? THEN total ELSE 0 END), 0) AS today_cash_collected,
       COALESCE(SUM(CASE WHEN ${PAID_SALE} AND ${CASH} THEN total ELSE 0 END), 0) AS all_time_cash_collected
     FROM orders${where ? ` WHERE ${where}` : ""}`;
}

/**
 * The summary tiles' line-level sums (units and COGS). Placeholders: 2 pairs of today's bounds,
 * then whatever `where` (an extra condition over `oi` and `o`, optional) needs.
 */
export function summaryItemsSql(where = "") {
  return `SELECT
       COALESCE(SUM(oi.quantity), 0) AS all_time_units_sold,
       COALESCE(SUM(CASE WHEN o.created_at BETWEEN ? AND ? THEN oi.quantity ELSE 0 END), 0) AS today_units_sold,
       COALESCE(SUM(${LINE_COGS_EXPR}), 0) AS all_time_cogs,
       COALESCE(SUM(CASE WHEN o.created_at BETWEEN ? AND ? THEN ${LINE_COGS_EXPR} ELSE 0 END), 0) AS today_cogs
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN menu_products mp ON mp.id = oi.product_id
     LEFT JOIN (
       SELECT order_item_id, SUM(line_cost) AS consumption_cost
         FROM order_inventory_consumptions
        WHERE order_item_id IS NOT NULL AND reversed_at IS NULL
        GROUP BY order_item_id
     ) oic_sum ON oic_sum.order_item_id = oi.id
     WHERE ${PRODUCT_SALE_CONDITIONS.join(" AND ")}${where ? ` AND ${where}` : ""}`;
}

/** One day's order-level totals for sales_day_totals, with the same conditions as the tiles. */
export const DAY_ORDER_TOTALS_SQL = `SELECT
     COALESCE(SUM(CASE WHEN ${PAID_SALE} THEN 1 ELSE 0 END), 0) AS paid_orders,
     COALESCE(SUM(CASE WHEN ${PAID_SALE} THEN total ELSE 0 END), 0) AS paid_sales,
     COALESCE(SUM(CASE WHEN ${PAID_SALE} AND ${CASH} THEN total ELSE 0 END), 0) AS paid_cash_sales,
     COALESCE(SUM(CASE WHEN ${VOIDED} THEN 1 ELSE 0 END), 0) AS voided_orders,
     COALESCE(SUM(CASE WHEN ${PENDING} THEN 1 ELSE 0 END), 0) AS pending_orders
   FROM orders
  WHERE created_at BETWEEN ? AND ?`;

// ---- Staff report ----------------------------------------------------------------------------

/**
 * The staff report's order-level measures over `orders o`. The live report runs them per staff
 * member; the daily facts run them per order shape when a day is computed and store the results
 * (sales_day_staff_facts), so both use these exact expressions. cols: LIVE_STAFF_ORDER_COLUMNS.
 */
export function staffOrderMeasuresSql({ countAll, count, total, status, payStatus, method, confirmed, unconfirmed, lastConfirmed }) {
  const paid = `${payStatus} = 'Paid' AND ${status} <> 'Cancelled'`;
  const cash = `COALESCE(${method}, 'Cash') = 'Cash'`;
  const sum = (condition, value) => `COALESCE(SUM(CASE WHEN ${condition} THEN ${value} ELSE 0 END), 0)`;
  return [
    `${countAll} AS total_orders`,
    `${sum(paid, count)} AS orders_count`,
    `${sum(`${status} = 'Cancelled'`, count)} AS voided_orders_count`,
    `${sum(paid, total)} AS gross_sales`,
    `${sum(`${paid} AND ${cash}`, total)} AS cash_sales`,
    `${sum(`${paid} AND ${method} = 'GCash'`, total)} AS gcash_sales`,
    `${sum(`${paid} AND ${method} = 'Card'`, total)} AS card_sales`,
    `${sum(`${paid} AND ${unconfirmed}`, count)} AS unconfirmed_orders_count`,
    `${sum(`${paid} AND ${unconfirmed}`, total)} AS unconfirmed_sales`,
    `${sum(`${paid} AND ${cash} AND ${unconfirmed}`, total)} AS unconfirmed_cash_sales`,
    `${sum(`${paid} AND ${confirmed}`, count)} AS confirmed_orders_count`,
    `${sum(`${paid} AND ${confirmed}`, total)} AS confirmed_sales`,
    `${sum(`${paid} AND ${cash} AND ${confirmed}`, total)} AS confirmed_cash_sales`,
    `MAX(${lastConfirmed}) AS last_owner_confirmed_at`,
  ].join(",\n              ");
}

/** The column names staffOrderMeasuresSql produces, in order (last_owner_confirmed_at is a MAX). */
export const STAFF_ORDER_MEASURE_NAMES = [
  "total_orders", "orders_count", "voided_orders_count", "gross_sales", "cash_sales", "gcash_sales", "card_sales",
  "unconfirmed_orders_count", "unconfirmed_sales", "unconfirmed_cash_sales", "confirmed_orders_count",
  "confirmed_sales", "confirmed_cash_sales", "last_owner_confirmed_at",
];

/** Every orders.order_status value except 'Cancelled' (a test pins this to the column's ENUM). */
export const NOT_CANCELLED_ORDER_STATUSES = ["Pending", "Preparing", "Ready", "Completed"];

/** staffOrderMeasuresSql columns for live `orders o` rows. */
export const LIVE_STAFF_ORDER_COLUMNS = {
  countAll: "COUNT(*)",
  count: "1",
  total: "o.total",
  status: "o.order_status",
  payStatus: "o.payment_status",
  method: "o.payment_method",
  confirmed: "o.owner_confirmed_at IS NOT NULL",
  unconfirmed: "o.owner_confirmed_at IS NULL",
  lastConfirmed: "o.owner_confirmed_at",
};

/**
 * The order shape a staff fact row stands for, as SQL over `orders o`: the staff member, the
 * report's filters (payment method, order type, status) and the voiding user.
 */
export const STAFF_ORDER_SHAPE = [
  ["staff_id", "COALESCE(o.paid_by, o.created_by)"],
  ["payment_method", "o.payment_method"],
  ["order_type", "o.order_type"],
  ["order_status", "o.order_status"],
  ["voided_by", "o.voided_by"],
];

/** The staff facts' line measure columns (after the order measures). */
export const STAFF_LINE_MEASURE_NAMES = ["units_sold", "cogs", "uncosted_units"];

/**
 * The staff report's line measures (units, COGS, uncosted units) for paid, not voided orders.
 * groupColumns: [[name, expression over `o`], ...], selected first and grouped by.
 * extraConditions: more conditions, joined with AND.
 */
export function staffLinesSql(groupColumns, extraConditions = []) {
  return `SELECT ${groupColumns.map(([name, expr]) => `${expr} AS ${name}`).join(", ")},
              COALESCE(SUM(oi.quantity), 0) AS units_sold,
              COALESCE(SUM(${LINE_COGS_EXPR}), 0) AS cogs,
              COALESCE(SUM(CASE WHEN ${UNCOSTED_CASE_EXPR} THEN oi.quantity ELSE 0 END), 0) AS uncosted_units
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         LEFT JOIN menu_products mp ON mp.id = oi.product_id
         LEFT JOIN (
           SELECT order_item_id,
                  SUM(line_cost) AS consumption_cost,
                  SUM(CASE WHEN COALESCE(unit_cost_snapshot, 0) <= 0 THEN 1 ELSE 0 END) AS uncosted_ingredient_count
             FROM order_inventory_consumptions
            WHERE order_item_id IS NOT NULL AND reversed_at IS NULL
            GROUP BY order_item_id
         ) oic_sum ON oic_sum.order_item_id = oi.id
        WHERE ${[...PRODUCT_SALE_CONDITIONS, ...extraConditions].join(" AND ")}
        GROUP BY ${groupColumns.map(([, expr]) => expr).join(", ")}`;
}
