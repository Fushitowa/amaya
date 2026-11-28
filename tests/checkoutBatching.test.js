import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

// POST /api/orders now reads sizes and add-ons in one statement each, decrements all inventory (and
// all non-recipe stock) in one guarded UPDATE, and inserts every line in one INSERT. This pins the
// observable result on the real database: per-line rows, add-ons, consumptions and stock.
describe("Checkout batching (POST /api/orders)", () => {
  let server;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Batch");
  let admin;
  let staff;
  const inv = {};
  let latteId;
  let cookieId;

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin" });
    staff = await tracker.createUser({ role: "staff" });

    for (const [key, name, unit, quantity] of [["milk", `Batch Milk ${tag}`, "ml", 5000], ["syrup", `Batch Syrup ${tag}`, "ml", 2000], ["pearls", `Batch Pearls ${tag}`, "g", 3000]]) {
      const res = await server.requestJson("/api/inventory", {
        method: "POST",
        token: admin.token,
        body: { item: name, category: "Syrups & Purees", quantity, unit, purchasePrice: 500, packageQuantity: 1, contentsPerPackage: quantity },
      });
      assert.equal(res.status, 201, JSON.stringify(res.data));
      inv[key] = { id: Number(res.data.id), name, unit };
      tracker.inventoryItemIds.add(inv[key].id);
    }

    const [generalCat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'general')", [`BatchDrinks_${tag}`]);
    tracker.menuCategoryIds.add(Number(generalCat.insertId));
    const [snackCat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'single_fixed')", [`BatchSnacks_${tag}`]);
    tracker.menuCategoryIds.add(Number(snackCat.insertId));

    const line = (key, quantityUsed) => ({ inventoryItemId: inv[key].id, name: inv[key].name, quantityUsed, unit: inv[key].unit, stockUnit: inv[key].unit });
    const latte = await server.requestJson("/api/menu", {
      method: "POST",
      token: admin.token,
      body: {
        name: `Batch Latte ${tag}`,
        category: `BatchDrinks_${tag}`,
        price: "90.00",
        sizes: [
          { label: "Regular", price: 90, ingredients: [line("milk", 100), line("syrup", 20)] },
          { label: "Large", price: 110, ingredients: [line("milk", 150), line("syrup", 30)] },
        ],
        ingredients: [line("milk", 100), line("syrup", 20)],
        addons: [
          { label: "Pearl", price: 15, inventoryItemId: inv.pearls.id, quantityUsed: 30, unit: "g", stockUnit: "g" },
          { label: "Extra Syrup", price: 10, inventoryItemId: inv.syrup.id, quantityUsed: 10, unit: "ml", stockUnit: "ml" },
        ],
      },
    });
    assert.equal(latte.status, 201, JSON.stringify(latte.data));
    latteId = Number(latte.data.id);
    tracker.productIds.add(latteId);

    const cookie = await server.requestJson("/api/menu", {
      method: "POST",
      token: admin.token,
      body: { name: `Batch Cookie ${tag}`, category: `BatchSnacks_${tag}`, price: "55.00", costPrice: "20.00", stock: 20, sizes: [{ label: "Regular", price: 55 }], ingredients: [] },
    });
    assert.equal(cookie.status, 201, JSON.stringify(cookie.data));
    cookieId = Number(cookie.data.id);
    tracker.productIds.add(cookieId);
  });

  after(async () => {
    try {
      await tracker.cleanup();
    } finally {
      try {
        if (server) await server.close();
      } finally {
        await pool.end();
      }
    }
  });

  const inventoryQuantities = async () => {
    const ids = Object.values(inv).map((item) => item.id);
    const [rows] = await pool.execute(`SELECT id, quantity FROM inventory_items WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
    return new Map(rows.map((row) => [Number(row.id), Number(row.quantity)]));
  };
  const cookieStock = async () => Number((await pool.execute("SELECT stock_quantity FROM menu_products WHERE id = ?", [cookieId]))[0][0].stock_quantity);

  it("records every line, add-on, consumption and stock change of a mixed four-line order", async () => {
    const inventoryBefore = await inventoryQuantities();
    const cookieBefore = await cookieStock();

    const res = await server.requestJson("/api/orders", {
      method: "POST",
      token: staff.token,
      body: {
        type: "Takeout",
        paymentMethod: "Cash",
        items: [
          { productId: latteId, size: "Regular", quantity: 2, addons: ["pearl"] }, // lower case on purpose
          { productId: latteId, size: "Large", quantity: 1, addons: ["Pearl", "Extra Syrup"] },
          { productId: cookieId, size: "Regular", quantity: 3 },
          { productId: latteId, size: "Regular", quantity: 1 }, // same product and size as line 1, own line
        ],
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const [[order]] = await pool.execute("SELECT id, subtotal FROM orders WHERE order_number = ?", [res.data.id]);
    assert.equal(Number(order.subtotal), 2 * 105 + 135 + 3 * 55 + 90);

    const [lines] = await pool.execute(
      "SELECT id, product_id, size_label, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY id",
      [order.id],
    );
    assert.deepEqual(
      lines.map((row) => [Number(row.product_id), row.size_label, Number(row.quantity), Number(row.unit_price)]),
      [[latteId, "Regular", 2, 105], [latteId, "Large", 1, 135], [cookieId, "Regular", 3, 55], [latteId, "Regular", 1, 90]],
      "one row per line, in order, priced with their add-ons",
    );
    const [line1, line2, line3, line4] = lines.map((row) => Number(row.id));

    const [addons] = await pool.execute(
      `SELECT order_item_id, addon_name_snapshot FROM order_item_addons WHERE order_item_id IN (?, ?, ?, ?) ORDER BY id`,
      [line1, line2, line3, line4],
    );
    assert.deepEqual(
      addons.map((row) => [Number(row.order_item_id), row.addon_name_snapshot]),
      [[line1, "Pearl"], [line2, "Pearl"], [line2, "Extra Syrup"]],
      "add-ons land on their own line, with the menu's spelling even when typed in lower case",
    );

    const [consumptions] = await pool.execute(
      "SELECT order_item_id, inventory_item_id, quantity_used, source FROM order_inventory_consumptions WHERE order_id = ? ORDER BY order_item_id, source, inventory_item_id",
      [order.id],
    );
    // Sorted in JS on both sides: `source` is an ENUM, which MariaDB orders by declaration, not alphabetically.
    const bySameKey = (a, b) => a[0] - b[0] || a[3].localeCompare(b[3]) || a[1] - b[1] || a[2] - b[2];
    const used = consumptions
      .map((row) => [Number(row.order_item_id), Number(row.inventory_item_id), Number(row.quantity_used), row.source])
      .sort(bySameKey);
    const expected = [
      [line1, inv.pearls.id, 60, "addon"],
      [line1, inv.milk.id, 200, "recipe"],
      [line1, inv.syrup.id, 40, "recipe"],
      [line2, inv.pearls.id, 30, "addon"],
      [line2, inv.syrup.id, 10, "addon"],
      [line2, inv.milk.id, 150, "recipe"],
      [line2, inv.syrup.id, 30, "recipe"],
      [line4, inv.milk.id, 100, "recipe"],
      [line4, inv.syrup.id, 20, "recipe"],
    ].sort(bySameKey);
    assert.deepEqual(used, expected, "each line's consumptions point at that line's own order_items row");

    const inventoryAfter = await inventoryQuantities();
    assert.equal(inventoryBefore.get(inv.milk.id) - inventoryAfter.get(inv.milk.id), 450);
    assert.equal(inventoryBefore.get(inv.syrup.id) - inventoryAfter.get(inv.syrup.id), 100);
    assert.equal(inventoryBefore.get(inv.pearls.id) - inventoryAfter.get(inv.pearls.id), 90);
    assert.equal(cookieBefore - (await cookieStock()), 3, "non-recipe stock drops by the order's total quantity");
  });

  it("changes nothing when one line asks for more than the stock allows", async () => {
    const inventoryBefore = await inventoryQuantities();
    const cookieBefore = await cookieStock();
    const res = await server.requestJson("/api/orders", {
      method: "POST",
      token: staff.token,
      body: {
        type: "Takeout",
        paymentMethod: "Cash",
        items: [
          { productId: latteId, size: "Regular", quantity: 1, addons: ["Pearl"] },
          { productId: cookieId, size: "Regular", quantity: 999 },
        ],
      },
    });
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.deepEqual(await inventoryQuantities(), inventoryBefore);
    assert.equal(await cookieStock(), cookieBefore);
  });

  it("rejects an add-on the menu item does not have", async () => {
    const res = await server.requestJson("/api/orders", {
      method: "POST",
      token: staff.token,
      body: { type: "Takeout", paymentMethod: "Cash", items: [{ productId: latteId, size: "Regular", quantity: 1, addons: ["Gold Flakes"] }] },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.message, /add-on .* no longer available/i);
  });
});
