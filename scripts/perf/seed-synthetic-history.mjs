// Seeds a realistic sales history into a throwaway *_perf_test schema, so report queries can be
// timed and EXPLAINed at the size the store will reach (the real database is still tiny).
//
//   node scripts/perf/seed-synthetic-history.mjs [--schema amaya_perf_test] [--days 365]
//        [--orders-per-day 150] [--seed 7] [--reset]
//
// Refuses any schema whose name does not end in "_perf_test". --reset drops and recreates that
// schema first. Credentials come from api/.env. The schema is built with the project's own
// migration runner, then filled with bulk INSERTs (orders, lines, add-ons, ingredient
// consumptions, status events, stock movements), dated in Asia/Manila business hours.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const schema = arg("schema", "amaya_perf_test");
const days = Number(arg("days", 365));
const ordersPerDay = Number(arg("orders-per-day", 150));
const seed = Number(arg("seed", 7));
const reset = process.argv.includes("--reset");
if (!/^[a-z0-9_]+_perf_test$/.test(schema)) throw new Error(`Refusing schema "${schema}": the name must end in _perf_test.`);
if (!(days > 0 && days <= 3650) || !(ordersPerDay > 0 && ordersPerDay <= 2000)) throw new Error("Out-of-range --days or --orders-per-day.");

const { default: dotenv } = await import(pathToFileURL(path.join(ROOT, "api/node_modules/dotenv/lib/main.js")).href);
dotenv.config({ path: path.join(ROOT, "api/.env"), quiet: true });
const { default: mysql } = await import(pathToFileURL(path.join(ROOT, "api/node_modules/mysql2/promise.js")).href);
const credentials = {
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
};

function mulberry32(state) {
  return () => {
    state |= 0; state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(seed);
const pick = (list) => list[Math.floor(rand() * list.length)];
const weighted = (pairs) => {
  let r = rand() * pairs.reduce((sum, [, weight]) => sum + weight, 0);
  for (const [value, weight] of pairs) if ((r -= weight) < 0) return value;
  return pairs[0][0];
};
const pad = (n, width = 2) => String(n).padStart(width, "0");
const money = (n) => Math.round(n * 100) / 100;

// 1. Schema: create (or recreate) it, then run the project's migrations against it.
const admin = await mysql.createConnection(credentials);
if (reset) await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
await admin.query(`CREATE DATABASE IF NOT EXISTS \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
await admin.end();
const migrate = spawnSync(process.execPath, [path.join(ROOT, "api/src/migrate.js")], {
  cwd: path.join(ROOT, "api"),
  env: { ...process.env, DB_NAME: schema },
  encoding: "utf8",
});
if (migrate.status !== 0) throw new Error(`Migrations failed for ${schema}:\n${migrate.stdout}\n${migrate.stderr}`);
console.log(`[${schema}] migrations current`);

const db = await mysql.createConnection({ ...credentials, database: schema, timezone: "+08:00" });
await db.query("SET time_zone = '+08:00'");
const [[{ existing }]] = await db.query("SELECT COUNT(*) AS existing FROM orders");
if (Number(existing) > 0) {
  await db.end();
  throw new Error(`[${schema}] already has ${existing} orders; rerun with --reset to start over.`);
}

// 2. Reference data: one owner, six cashiers, a category, 60 products, 45 inventory items.
const HASH = "$2a$04$abcdefghijklmnopqrstuuS3oZ1h1eW0E8b5r8wFf9b2s2M1n1x2a";
await db.query("INSERT INTO users (username, display_name, password_hash, role, is_active) VALUES ?", [[
  ["perf_owner", "Perf Owner", HASH, "admin", 1],
  ...Array.from({ length: 6 }, (_, i) => ["staff", `Perf Cashier ${i + 1}`, HASH, "staff", 1]),
]]);
const [userRows] = await db.query("SELECT id, role, display_name FROM users ORDER BY id");
const owner = userRows.find((u) => u.role === "admin");
const cashiers = userRows.filter((u) => u.role === "staff" && String(u.display_name).startsWith("Perf Cashier"));

const [category] = await db.query("INSERT INTO menu_categories (name, operational_family) VALUES ('Perf Drinks', 'general')");
const categoryNames = ["Milk Tea", "Coffee", "Fruit Tea", "Frappe", "Snacks"];
await db.query("INSERT INTO menu_products (name, category_id, base_price, cost_price, stock_quantity, is_available) VALUES ?", [
  Array.from({ length: 60 }, (_, i) => [`Perf Drink ${i + 1}`, category.insertId, 80 + (i % 7) * 10, 0, 1000, 1]),
]);
const [products] = await db.query("SELECT id, name, base_price FROM menu_products ORDER BY id");
// inventory_items.category must name a row in inventory_categories.
await db.query("INSERT IGNORE INTO inventory_categories (name) VALUES ('Perf Ingredients')");
await db.query("INSERT INTO inventory_items (name, category, unit, quantity, unit_cost) VALUES ?", [
  Array.from({ length: 45 }, (_, i) => [`Perf Ingredient ${i + 1}`, "Perf Ingredients", i < 40 ? "g" : "pcs", 1_000_000, money(0.05 + (i % 9) * 0.07)]),
]);
const [inventory] = await db.query("SELECT id, name, unit, unit_cost FROM inventory_items ORDER BY id");
const recipeItems = inventory.filter((item) => item.unit === "g");
const addonItems = inventory.filter((item) => item.unit === "pcs");
const ADDONS = ["Pearl", "Nata", "Cream Cheese", "Extra Shot", "Pudding"];
const recipes = new Map(products.map((p) => {
  const used = new Set();
  const lines = [];
  const count = 3 + Math.floor(rand() * 4);
  while (lines.length < count) {
    const item = pick(recipeItems);
    if (used.has(item.id)) continue;
    used.add(item.id);
    lines.push({ item, grams: 5 + Math.floor(rand() * 40) });
  }
  return [Number(p.id), { lines, category: categoryNames[Number(p.id) % categoryNames.length] }];
}));

// 3. History: one Manila business day at a time, bulk-inserted.
const [[{ nextOrder }]] = await db.query("SELECT COALESCE(MAX(id), 0) + 1 AS nextOrder FROM orders");
const [[{ nextItem }]] = await db.query("SELECT COALESCE(MAX(id), 0) + 1 AS nextItem FROM order_items");
let orderId = Number(nextOrder);
let itemId = Number(nextItem);
const totals = { orders: 0, lines: 0, addons: 0, consumptions: 0, events: 0, movements: 0 };
const started = Date.now();
const todayManila = new Date(Date.now() + 8 * 3600e3);
const startDay = Date.UTC(todayManila.getUTCFullYear(), todayManila.getUTCMonth(), todayManila.getUTCDate()) - days * 86400e3;

const ORDER_COLS = ["id", "order_number", "customer_name", "order_type", "order_status", "payment_status", "payment_method", "subtotal", "discount_amount", "tax_amount", "total", "cash_tendered", "change_due", "paid_at", "created_by", "cashier_name", "paid_by", "completed_by", "completed_at", "owner_confirmed_at", "owner_confirmed_by", "voided_by", "voided_at", "void_reason", "station_name", "created_at", "updated_at"];
const ITEM_COLS = ["id", "order_id", "product_id", "product_name_snapshot", "category_name_snapshot", "quantity", "size_label", "sugar_level", "unit_price", "unit_cost_snapshot"];
const CONS_COLS = ["order_id", "order_item_id", "order_number", "product_name_snapshot", "inventory_item_id", "inventory_item_name_snapshot", "quantity_used", "unit", "unit_cost_snapshot", "line_cost", "source", "created_at"];
const EVENT_COLS = ["order_id", "from_status", "to_status", "changed_by", "actor_name_snapshot", "reason", "created_at"];
// Checkout writes one stock movement per inventory item an order uses (api/src/routes/orders.js).
const MOVEMENT_COLS = ["inventory_item_id", "user_id", "actor_name_snapshot", "movement_type", "item_name_snapshot", "quantity_change", "unit", "order_id", "note", "created_at"];
const insert = async (table, cols, rows) => {
  for (let i = 0; i < rows.length; i += 2000) {
    await db.query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ?`, [rows.slice(i, i + 2000)]);
  }
};

await db.query("SET foreign_key_checks = 1");
for (let day = 0; day < days; day += 1) {
  const dayStart = startDay + day * 86400e3; // 00:00 Manila, expressed as a UTC date carrying Manila wall time
  const date = new Date(dayStart);
  const ymd = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const count = Math.max(20, Math.round(ordersPerDay * (0.7 + rand() * 0.6) * (date.getUTCDay() % 6 === 0 ? 1.25 : 1)));
  const orders = [];
  const items = [];
  const addons = [];
  const consumptions = [];
  const events = [];
  const movements = [];
  const confirmedDay = day < days - 2;
  for (let n = 0; n < count; n += 1) {
    const firstConsumption = consumptions.length;
    const seconds = 8 * 3600 + Math.floor(rand() * 12 * 3600);
    const stamp = `${ymd} ${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
    const cashier = pick(cashiers);
    const orderNumber = `SY-${ymd.replaceAll("-", "")}-${pad(n + 1, 4)}`;
    const voided = rand() < 0.03;
    const method = weighted([["Cash", 60], ["GCash", 30], ["Card", 10]]);
    let subtotal = 0;
    const lineCount = weighted([[1, 45], [2, 30], [3, 15], [4, 10]]);
    for (let l = 0; l < lineCount; l += 1) {
      const product = pick(products);
      const recipe = recipes.get(Number(product.id));
      const large = rand() < 0.35;
      const quantity = weighted([[1, 75], [2, 20], [3, 5]]);
      const addon = rand() < 0.3 ? pick(ADDONS) : null;
      const unitPrice = money(Number(product.base_price) + (large ? 15 : 0) + (addon ? 15 : 0));
      let lineCost = 0;
      const id = itemId++;
      for (const { item, grams } of recipe.lines) {
        const used = Math.round(grams * (large ? 1.3 : 1) * quantity * 1000) / 1000;
        const cost = Math.round(used * Number(item.unit_cost) * 10000) / 10000;
        lineCost += cost;
        consumptions.push([orderId, id, orderNumber, product.name, item.id, item.name, used, "g", item.unit_cost, cost, "recipe", stamp]);
      }
      if (addon) {
        const item = addonItems[ADDONS.indexOf(addon) % addonItems.length];
        const cost = Math.round(quantity * Number(item.unit_cost) * 10000) / 10000;
        lineCost += cost;
        consumptions.push([orderId, id, orderNumber, product.name, item.id, item.name, quantity, "pcs", item.unit_cost, cost, "addon", stamp]);
        addons.push([id, addon, 15]);
      }
      items.push([id, orderId, product.id, product.name, recipe.category, quantity, large ? "Large" : "Regular", pick(["", "50%", "100%"]), unitPrice, Math.round((lineCost / quantity) * 10000) / 10000]);
      subtotal = money(subtotal + unitPrice * quantity);
    }
    const usedByItem = new Map();
    for (const row of consumptions.slice(firstConsumption)) {
      const entry = usedByItem.get(row[4]) || { name: row[5], unit: row[7], quantity: 0 };
      entry.quantity = Math.round((entry.quantity + row[6]) * 1000) / 1000;
      usedByItem.set(row[4], entry);
    }
    for (const [itemIdUsed, { name, unit, quantity }] of usedByItem) {
      movements.push([itemIdUsed, cashier.id, cashier.display_name, "usage", name, -quantity, unit, orderId, `Sold in ${orderNumber}`, stamp]);
    }
    const total = subtotal;
    const tendered = method === "Cash" ? Math.ceil(total / 50) * 50 : null;
    orders.push([
      orderId, orderNumber, "Walk-in Customer", weighted([["Takeout", 55], ["Dine-in", 35], ["Counter", 10]]),
      voided ? "Cancelled" : "Completed", "Paid", method, subtotal, 0, 0, total,
      tendered, tendered == null ? null : money(tendered - total), stamp, cashier.id, cashier.display_name, cashier.id,
      voided ? null : cashier.id, voided ? null : stamp, confirmedDay ? stamp : null, confirmedDay ? owner.id : null,
      voided ? owner.id : null, voided ? stamp : null, voided ? "Synthetic void" : null, "Till 1", stamp, stamp,
    ]);
    events.push([orderId, null, "Pending", cashier.id, cashier.display_name, "Order created", stamp]);
    events.push([orderId, "Pending", voided ? "Cancelled" : "Completed", voided ? owner.id : cashier.id, voided ? owner.display_name : cashier.display_name, voided ? "Synthetic void" : null, stamp]);
    orderId += 1;
  }
  await db.beginTransaction();
  await insert("orders", ORDER_COLS, orders);
  await insert("order_items", ITEM_COLS, items);
  await insert("order_item_addons", ["order_item_id", "addon_name_snapshot", "addon_price_snapshot"], addons);
  await insert("order_inventory_consumptions", CONS_COLS, consumptions);
  await insert("order_status_events", EVENT_COLS, events);
  await insert("inventory_movements", MOVEMENT_COLS, movements);
  await db.commit();
  totals.orders += orders.length;
  totals.lines += items.length;
  totals.addons += addons.length;
  totals.consumptions += consumptions.length;
  totals.events += events.length;
  totals.movements += movements.length;
  if ((day + 1) % 30 === 0 || day === days - 1) {
    console.log(`[${schema}] ${day + 1}/${days} days: ${totals.orders} orders, ${totals.lines} lines, ${totals.consumptions} consumptions (${Math.round((Date.now() - started) / 1000)} s)`);
  }
}
for (const table of ["orders", "order_items", "order_item_addons", "order_inventory_consumptions", "order_status_events", "inventory_movements"]) {
  await db.query(`ANALYZE TABLE ${table}`);
}
await db.end();
console.log(`[${schema}] done: ${JSON.stringify(totals)} in ${Math.round((Date.now() - started) / 1000)} s`);
