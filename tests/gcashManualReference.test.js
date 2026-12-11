import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import process from "node:process";
import pool from "../api/src/database.js";
import { createTestApp, createCleanupTracker, makeUniqueTag } from "./helpers/testServer.js";
import { extractGcashReference } from "../api/src/utils/gcashReference.js";

// Manual GCash (gateway off): the cashier types the 13-digit reference number from the
// customer's receipt. The server must insist on it and refuse a number already used.

describe("Manual GCash reference number", () => {
  let server;
  let baseUrl;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("GcashRef");
  let admin;
  let staff;
  let productId;
  let inventoryId;
  const saved = {};
  // 13 digits, different on every run so earlier test data can never collide.
  const base = BigInt(Date.now()) * 10n;
  const ref = (n) => String(base + BigInt(n)).padStart(13, "0").slice(-13);

  async function request(path, { method = "GET", token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    return { status: res.status, data };
  }
  const gcashOrder = (notes, token = staff.token, extra = {}) => request("/api/orders", {
    method: "POST",
    token,
    body: { type: "Takeout", paymentMethod: "GCash", ...(notes === undefined ? {} : { notes }), items: [{ productId, size: "Regular", quantity: 1 }], ...extra },
  });

  before(async () => {
    saved.env = { GCASH_GATEWAY_ENABLED: process.env.GCASH_GATEWAY_ENABLED };
    delete process.env.GCASH_GATEWAY_ENABLED; // manual GCash only happens with the gateway off
    await pool.execute(
      `INSERT INTO business_settings (id, business_name, enforce_shift_gate) VALUES (1, 'Amaya Test Store', FALSE)
       ON DUPLICATE KEY UPDATE enforce_shift_gate = FALSE`,
    );
    server = http.createServer(createTestApp());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    admin = await tracker.createUser({ role: "admin" });
    staff = await tracker.createUser({ role: "staff" });

    const inv = await request("/api/inventory", {
      method: "POST",
      token: admin.token,
      body: { item: `GcashRef Beans ${tag}`, category: "Syrups & Purees", quantity: 1000, unit: "g", purchasePrice: 500, packageQuantity: 1, contentsPerPackage: 1000 },
    });
    assert.equal(inv.status, 201, JSON.stringify(inv.data));
    inventoryId = Number(inv.data.id);
    tracker.inventoryItemIds.add(inventoryId);
    const [cat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'general')", [`GcashRefDrinks_${tag}`]);
    tracker.menuCategoryIds.add(Number(cat.insertId));
    const line = { inventoryItemId: inventoryId, name: `GcashRef Beans ${tag}`, quantityUsed: 10, unit: "g", stockUnit: "g" };
    const product = await request("/api/menu", {
      method: "POST",
      token: admin.token,
      body: { name: `GcashRef Latte ${tag}`, category: `GcashRefDrinks_${tag}`, price: "90.00", sizes: [{ label: "Regular", price: 90, ingredients: [line] }], ingredients: [line] },
    });
    assert.equal(product.status, 201, JSON.stringify(product.data));
    productId = Number(product.data.id);
    tracker.productIds.add(productId);
  });

  after(async () => {
    if (saved.env.GCASH_GATEWAY_ENABLED === undefined) delete process.env.GCASH_GATEWAY_ENABLED;
    else process.env.GCASH_GATEWAY_ENABLED = saved.env.GCASH_GATEWAY_ENABLED;
    try {
      await tracker.cleanup();
    } finally {
      try {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      } finally {
        await pool.end();
      }
    }
  });

  it("reads the reference number out of the order notes", () => {
    assert.equal(extractGcashReference("GCash ref 1234567890123"), "1234567890123");
    assert.equal(extractGcashReference("GCash ref 1234567890123 | no ice"), "1234567890123");
    assert.equal(extractGcashReference("GCash ref 12345"), null);
    assert.equal(extractGcashReference("GCash ref 12345678901234"), null, "14 digits is not a reference");
    assert.equal(extractGcashReference(null), null);
  });

  it("refuses a GCash order with no reference number", async () => {
    const res = await gcashOrder(undefined);
    assert.equal(res.status, 400, JSON.stringify(res.data));
    assert.match(res.data.message, /13-digit reference number/);
  });

  it("refuses a reference number that is not 13 digits", async () => {
    const res = await gcashOrder("GCash ref 12345");
    assert.equal(res.status, 400, JSON.stringify(res.data));
  });

  it("saves a valid reference with the order, marked Paid, and shows it in the order notes", async () => {
    const res = await gcashOrder(`GCash ref ${ref(1)} | less ice`);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const [[row]] = await pool.execute(
      "SELECT payment_status, payment_method, notes FROM orders WHERE order_number = ?",
      [res.data.id],
    );
    assert.equal(row.payment_status, "Paid");
    assert.equal(row.payment_method, "GCash");
    assert.equal(extractGcashReference(row.notes), ref(1));
  });

  it("refuses a reference number that is already on another order", async () => {
    const first = await gcashOrder(`GCash ref ${ref(2)}`);
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const second = await gcashOrder(`GCash ref ${ref(2)}`);
    assert.equal(second.status, 409, JSON.stringify(second.data));
    assert.match(second.data.message, /already used on order/);
  });

  it("lets the same retry through without calling it a reused number", async () => {
    const clientRequestId = `retry-${tag}`.slice(0, 64);
    const first = await gcashOrder(`GCash ref ${ref(3)}`, staff.token, { clientRequestId });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const again = await gcashOrder(`GCash ref ${ref(3)}`, staff.token, { clientRequestId });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal(again.data.id, first.data.id);
  });

  it("does not ask cash orders for a reference number", async () => {
    const res = await request("/api/orders", {
      method: "POST",
      token: staff.token,
      body: { type: "Takeout", paymentMethod: "Cash", items: [{ productId, size: "Regular", quantity: 1 }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
  });
});
