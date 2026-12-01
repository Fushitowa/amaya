import "./helpers/loadEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import process from "node:process";
import { createHmac } from "node:crypto";
import express from "../api/node_modules/express/index.js";
import pool from "../api/src/database.js";
import inventoryRoutes from "../api/src/routes/inventory.js";
import menuRoutes from "../api/src/routes/menu.js";
import orderRoutes from "../api/src/routes/orders.js";
import paymentRoutes from "../api/src/routes/payments.js";
import webhookRoutes from "../api/src/routes/webhooks.js";
import { sweepExpiredGatewayPayments } from "../api/src/services/paymentSettlementService.js";
import {
  extractIntentIdFromEvent,
  summarizeIntent,
  verifyWebhookSignature,
} from "../api/src/services/paymongoClient.js";
import { createCleanupTracker, makeUniqueTag } from "./helpers/testServer.js";

// GCash auto-detect through PayMongo QR Ph (migration 059). PayMongo is replaced by an in-memory
// fake behind globalThis.fetch, so these tests never reach the internet or move money.

const WEBHOOK_SECRET = "whsk_test_amaya_gateway_suite";
const realFetch = globalThis.fetch;

function sign(rawBody, { secret = WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000), live = false } = {}) {
  const sig = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return live ? `t=${t},te=,li=${sig}` : `t=${t},te=${sig},li=`;
}

// ---------------------------------------------------------------- fake PayMongo
const fake = {
  intents: new Map(),
  seq: 0,
  failCreate: false,
  calls: 0,
};

function intentResource(intent) {
  return {
    id: intent.id,
    type: "payment_intent",
    attributes: {
      amount: intent.amount,
      currency: "PHP",
      status: intent.status,
      livemode: false,
      client_key: `${intent.id}_client`,
      next_action: intent.status === "awaiting_next_action"
        ? { type: "consume_qr", code: { image_url: "data:image/png;base64,iVBORw0KGgo=" } }
        : null,
      payments: intent.payment ? [{ id: intent.payment.id, attributes: { ...intent.payment, status: "paid", currency: "PHP" } }] : [],
    },
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function fakeFetch(url, options = {}) {
  const href = String(url);
  if (!href.startsWith("https://api.paymongo.com/")) return realFetch(url, options);
  fake.calls += 1;
  const method = options.method || "GET";
  const path = href.replace("https://api.paymongo.com/v1", "");
  const body = options.body ? JSON.parse(options.body) : null;

  if (method === "POST" && path === "/payment_intents") {
    if (fake.failCreate) return jsonResponse(400, { errors: [{ code: "x", detail: "Test failure" }] });
    fake.seq += 1;
    const intent = { id: `pi_test_${fake.seq}_${Date.now()}`, amount: body.data.attributes.amount, status: "awaiting_payment_method", payment: null };
    fake.intents.set(intent.id, intent);
    return jsonResponse(200, { data: intentResource(intent) });
  }
  if (method === "POST" && path === "/payment_methods") {
    assert.equal(body.data.attributes.type, "qrph");
    return jsonResponse(200, { data: { id: `pm_test_${fake.seq}` } });
  }
  const attach = path.match(/^\/payment_intents\/([^/]+)\/attach$/);
  if (method === "POST" && attach) {
    const intent = fake.intents.get(decodeURIComponent(attach[1]));
    intent.status = "awaiting_next_action";
    return jsonResponse(200, { data: intentResource(intent) });
  }
  const get = path.match(/^\/payment_intents\/([^/]+)$/);
  if (method === "GET" && get) {
    const intent = fake.intents.get(decodeURIComponent(get[1]));
    if (!intent) return jsonResponse(404, { errors: [{ detail: "Not found" }] });
    return jsonResponse(200, { data: intentResource(intent) });
  }
  return jsonResponse(404, { errors: [{ detail: `Unhandled fake route ${method} ${path}` }] });
}

function customerPays(intentId, { amount } = {}) {
  const intent = fake.intents.get(intentId);
  intent.status = "succeeded";
  intent.payment = { id: `pay_test_${intentId}`, amount: amount ?? intent.amount, fee: 50 };
}

// ---------------------------------------------------------------- test server
function createApp() {
  const app = express();
  app.use("/api/webhooks", webhookRoutes);
  app.use(express.json({ limit: "9mb" }));
  app.use("/api/inventory", inventoryRoutes);
  app.use("/api/menu", menuRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/payments", paymentRoutes);
  app.use((error, _request, response, _next) => {
    const status = Number(error.status) || 500;
    if (status >= 500 && status !== 502 && status !== 503) console.error(error);
    response.status(status).json({ message: error.message });
  });
  return app;
}

describe("GCash QR payments through PayMongo", () => {
  let server;
  let baseUrl;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Gcash");
  let admin;
  let staff;
  let productId;
  let inventoryId;
  const saved = {};

  async function request(path, { method = "GET", token, body, raw, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await realFetch(`${baseUrl}${path}`, {
      method,
      headers: h,
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  const stock = async () => {
    const [[row]] = await pool.execute("SELECT quantity FROM inventory_items WHERE id = ?", [inventoryId]);
    return Number(row.quantity);
  };
  const orderRow = async (orderNumber) => {
    const [[row]] = await pool.execute(
      "SELECT id, order_status, payment_status, payment_method, paid_at, total FROM orders WHERE order_number = ?",
      [orderNumber],
    );
    return row;
  };
  const salesEntries = async (orderId) => {
    const [[row]] = await pool.execute(
      "SELECT COUNT(*) AS n FROM journal_entries WHERE order_id = ? AND entry_type = 'sales_revenue' AND is_reversal = FALSE",
      [orderId],
    );
    return Number(row.n);
  };
  const txRow = async (paymentId) => {
    const [[row]] = await pool.execute("SELECT * FROM payment_transactions WHERE id = ?", [paymentId]);
    return row;
  };
  const startQr = (quantity = 1, token = staff.token) => request("/api/payments/gcash", {
    method: "POST",
    token,
    body: { type: "Takeout", paymentMethod: "GCash", items: [{ productId, size: "Regular", quantity }] },
  });
  const inKitchen = async (orderNumber) => {
    const res = await request("/api/orders/active-queue", { token: staff.token });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.some((o) => o.id === orderNumber);
  };

  before(async () => {
    saved.env = {
      GCASH_GATEWAY_ENABLED: process.env.GCASH_GATEWAY_ENABLED,
      PAYMONGO_SECRET_KEY: process.env.PAYMONGO_SECRET_KEY,
      PAYMONGO_WEBHOOK_SECRET: process.env.PAYMONGO_WEBHOOK_SECRET,
    };
    process.env.GCASH_GATEWAY_ENABLED = "true";
    process.env.PAYMONGO_SECRET_KEY = "sk_test_fake_for_tests";
    process.env.PAYMONGO_WEBHOOK_SECRET = WEBHOOK_SECRET;
    globalThis.fetch = fakeFetch;

    await pool.execute(
      `INSERT INTO business_settings (id, business_name, enforce_shift_gate) VALUES (1, 'Amaya Test Store', FALSE)
       ON DUPLICATE KEY UPDATE enforce_shift_gate = FALSE`,
    );
    server = http.createServer(createApp());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    admin = await tracker.createUser({ role: "admin" });
    staff = await tracker.createUser({ role: "staff" });

    const inv = await request("/api/inventory", {
      method: "POST",
      token: admin.token,
      body: { item: `Gcash Beans ${tag}`, category: "Syrups & Purees", quantity: 1000, unit: "g", purchasePrice: 500, packageQuantity: 1, contentsPerPackage: 1000 },
    });
    assert.equal(inv.status, 201, JSON.stringify(inv.data));
    inventoryId = Number(inv.data.id);
    tracker.inventoryItemIds.add(inventoryId);

    const [cat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'general')", [`GcashDrinks_${tag}`]);
    tracker.menuCategoryIds.add(Number(cat.insertId));
    const line = { inventoryItemId: inventoryId, name: `Gcash Beans ${tag}`, quantityUsed: 10, unit: "g", stockUnit: "g" };
    const product = await request("/api/menu", {
      method: "POST",
      token: admin.token,
      body: {
        name: `Gcash Latte ${tag}`,
        category: `GcashDrinks_${tag}`,
        price: "90.00",
        sizes: [{ label: "Regular", price: 90, ingredients: [line] }],
        ingredients: [line],
      },
    });
    assert.equal(product.status, 201, JSON.stringify(product.data));
    productId = Number(product.data.id);
    tracker.productIds.add(productId);
  });

  after(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(saved.env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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

  beforeEach(() => {
    fake.failCreate = false;
  });

  it("verifies PayMongo signatures over the raw body", () => {
    const raw = Buffer.from('{"data":{"id":"evt_1"}}');
    const now = Math.floor(Date.now() / 1000);
    assert.equal(verifyWebhookSignature(raw, sign(raw.toString(), { t: now }), WEBHOOK_SECRET), true, "test-mode te");
    assert.equal(verifyWebhookSignature(raw, sign(raw.toString(), { t: now, live: true }), WEBHOOK_SECRET), true, "live-mode li");
    assert.equal(verifyWebhookSignature(raw, sign(raw.toString(), { secret: "wrong" }), WEBHOOK_SECRET), false, "wrong secret");
    assert.equal(verifyWebhookSignature(Buffer.from('{"data":{"id":"evt_2"}}'), sign(raw.toString()), WEBHOOK_SECRET), false, "body changed");
    assert.equal(verifyWebhookSignature(raw, sign(raw.toString(), { t: now - 3600 }), WEBHOOK_SECRET), false, "stale timestamp");
    assert.equal(verifyWebhookSignature(raw, undefined, WEBHOOK_SECRET), false, "missing header");
    assert.equal(verifyWebhookSignature(raw, sign(raw.toString()), ""), false, "no secret configured");
  });

  it("finds the intent id in payment events and summarizes intents", () => {
    assert.equal(
      extractIntentIdFromEvent({ data: { attributes: { data: { id: "pay_1", attributes: { payment_intent_id: "pi_9" } } } } }),
      "pi_9",
    );
    assert.equal(extractIntentIdFromEvent({ data: { attributes: { data: { id: "pi_7", attributes: {} } } } }), "pi_7");
    assert.equal(extractIntentIdFromEvent({ data: { attributes: { data: { id: "pm_1", attributes: {} } } } }), null);
    const summary = summarizeIntent({
      id: "pi_1",
      attributes: {
        status: "succeeded", amount: 9000, currency: "PHP", livemode: false,
        payments: [{ id: "pay_1", attributes: { status: "paid", amount: 9000, fee: 150, currency: "PHP" } }],
      },
    });
    assert.deepEqual(summary.payment, { id: "pay_1", amount: 9000, fee: 150, currency: "PHP", status: "paid" });
  });

  it("refuses manual GCash checkout for staff while the gateway is on", async () => {
    const res = await request("/api/orders", {
      method: "POST",
      token: staff.token,
      body: { type: "Takeout", paymentMethod: "GCash", items: [{ productId, size: "Regular", quantity: 1 }] },
    });
    assert.equal(res.status, 409, JSON.stringify(res.data));
  });

  it("saves the order Unpaid, holds stock, hides it from the kitchen, then settles on poll", async () => {
    const before = await stock();
    const res = await startQr(2);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.status, "pending");
    assert.match(res.data.qrImageDataUri, /^data:image\/png;base64,/);
    assert.equal(res.data.amount, 180);

    const order = await orderRow(res.data.orderNumber);
    assert.equal(order.payment_status, "Unpaid");
    assert.equal(order.payment_method, "GCash");
    assert.equal(order.paid_at, null);
    assert.equal(await salesEntries(order.id), 0, "no sale posted before the money arrives");
    assert.equal(before - (await stock()), 20, "stock is held while the QR is open");
    assert.equal(await inKitchen(res.data.orderNumber), false, "kitchen does not see an unpaid QR order");

    const manual = await request(`/api/orders/${res.data.orderNumber}/payment`, {
      method: "PATCH",
      token: staff.token,
      body: { paymentMethod: "GCash" },
    });
    assert.equal(manual.status, 409, "the cashier can't mark it paid by hand");

    const stillPending = await request(`/api/payments/${res.data.paymentId}`, { token: staff.token });
    assert.equal(stillPending.data.status, "pending");

    const tx = await txRow(res.data.paymentId);
    customerPays(tx.provider_intent_id);
    const polled = await request(`/api/payments/${res.data.paymentId}`, { token: staff.token });
    assert.equal(polled.status, 200, JSON.stringify(polled.data));
    assert.equal(polled.data.status, "paid");
    assert.equal(polled.data.order.id, res.data.orderNumber);

    const paid = await orderRow(res.data.orderNumber);
    assert.equal(paid.payment_status, "Paid");
    assert.notEqual(paid.paid_at, null);
    assert.equal(await salesEntries(paid.id), 1);
    assert.equal(await inKitchen(res.data.orderNumber), true, "kitchen sees it once paid");
    const settled = await txRow(res.data.paymentId);
    assert.equal(Number(settled.fee_centavos), 50);

    // Polling again changes nothing.
    await request(`/api/payments/${res.data.paymentId}`, { token: staff.token });
    assert.equal(await salesEntries(paid.id), 1, "settled once");
  });

  it("settles from a signed webhook once, and rejects forged or duplicate events", async () => {
    const res = await startQr(1);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const tx = await txRow(res.data.paymentId);
    customerPays(tx.provider_intent_id);

    const event = {
      data: {
        id: `evt_${tag}_paid`,
        type: "event",
        attributes: {
          type: "payment.paid",
          livemode: false,
          data: { id: `pay_test_${tx.provider_intent_id}`, type: "payment", attributes: { payment_intent_id: tx.provider_intent_id } },
        },
      },
    };
    const raw = JSON.stringify(event);

    const forged = await request("/api/webhooks/paymongo", {
      method: "POST",
      raw,
      headers: { "Content-Type": "application/json", "Paymongo-Signature": sign(raw, { secret: "attacker" }) },
    });
    assert.equal(forged.status, 401);
    assert.equal((await orderRow(res.data.orderNumber)).payment_status, "Unpaid", "forged event changed nothing");

    const ok = await request("/api/webhooks/paymongo", {
      method: "POST",
      raw,
      headers: { "Content-Type": "application/json", "Paymongo-Signature": sign(raw) },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const order = await orderRow(res.data.orderNumber);
    assert.equal(order.payment_status, "Paid");

    const again = await request("/api/webhooks/paymongo", {
      method: "POST",
      raw,
      headers: { "Content-Type": "application/json", "Paymongo-Signature": sign(raw) },
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.duplicate, true);
    assert.equal(await salesEntries(order.id), 1);
  });

  it("cancel voids the order and gives the stock back", async () => {
    const before = await stock();
    const res = await startQr(3);
    assert.equal(before - (await stock()), 30);
    const cancelled = await request(`/api/payments/${res.data.paymentId}/cancel`, { method: "POST", token: staff.token, body: {} });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
    assert.equal(cancelled.data.status, "cancelled");
    assert.equal((await orderRow(res.data.orderNumber)).order_status, "Cancelled");
    assert.equal(await stock(), before, "stock restored");

    // Money arriving after a cancel is never silently accepted.
    const tx = await txRow(res.data.paymentId);
    customerPays(tx.provider_intent_id);
    const late = await request(`/api/payments/${res.data.paymentId}`, { token: staff.token });
    assert.equal(late.data.status, "cancelled", "a closed QR is not re-polled");
    const event = {
      data: {
        id: `evt_${tag}_late`,
        attributes: { type: "payment.paid", data: { attributes: { payment_intent_id: tx.provider_intent_id } } },
      },
    };
    const raw = JSON.stringify(event);
    await request("/api/webhooks/paymongo", {
      method: "POST",
      raw,
      headers: { "Content-Type": "application/json", "Paymongo-Signature": sign(raw) },
    });
    const reviewed = await txRow(res.data.paymentId);
    assert.equal(reviewed.status, "needs_review");
    assert.match(reviewed.review_reason, /voided|cancelled/);
    assert.equal((await orderRow(res.data.orderNumber)).payment_status, "Unpaid");
  });

  it("cancel is refused once the money has arrived, and settles instead", async () => {
    const res = await startQr(1);
    const tx = await txRow(res.data.paymentId);
    customerPays(tx.provider_intent_id);
    const cancelled = await request(`/api/payments/${res.data.paymentId}/cancel`, { method: "POST", token: staff.token, body: {} });
    assert.equal(cancelled.data.status, "paid");
    assert.equal((await orderRow(res.data.orderNumber)).payment_status, "Paid");
  });

  it("a wrong amount is flagged for review, not marked paid", async () => {
    const res = await startQr(1);
    const tx = await txRow(res.data.paymentId);
    customerPays(tx.provider_intent_id, { amount: 100 });
    const polled = await request(`/api/payments/${res.data.paymentId}`, { token: staff.token });
    assert.equal(polled.data.status, "needs_review");
    assert.equal((await orderRow(res.data.orderNumber)).payment_status, "Unpaid");
    const [[note]] = await pool.execute(
      "SELECT COUNT(*) AS n FROM notifications WHERE event_key = ? AND user_id = ?",
      [`gcash-review-${res.data.paymentId}`, admin.id],
    );
    assert.equal(Number(note.n), 1, "admins are told");
  });

  it("the sweep closes an expired QR and restores stock", async () => {
    const before = await stock();
    const res = await startQr(2);
    await pool.execute("UPDATE payment_transactions SET qr_expires_at = NOW() - INTERVAL 10 MINUTE WHERE id = ?", [res.data.paymentId]);
    await sweepExpiredGatewayPayments();
    assert.equal((await txRow(res.data.paymentId)).status, "expired");
    assert.equal((await orderRow(res.data.orderNumber)).order_status, "Cancelled");
    assert.equal(await stock(), before);
  });

  it("a QR that PayMongo can't make releases the order and its stock", async () => {
    const before = await stock();
    fake.failCreate = true;
    const res = await startQr(1);
    assert.equal(res.status, 502, JSON.stringify(res.data));
    assert.match(res.data.message, /PayMongo/);
    assert.equal(await stock(), before);
    const [[tx]] = await pool.execute(
      `SELECT pt.status, o.order_status FROM payment_transactions pt JOIN orders o ON o.id = pt.order_id
        WHERE pt.created_by = ? ORDER BY pt.id DESC LIMIT 1`,
      [staff.id],
    );
    assert.equal(tx.status, "failed");
    assert.equal(tx.order_status, "Cancelled");
  });

  it("reports the gateway setting without exposing keys", async () => {
    const res = await request("/api/payments/config", { token: staff.token });
    assert.deepEqual(Object.keys(res.data).sort(), ["gcashGatewayEnabled", "qrExpirySeconds"]);
    assert.equal(res.data.gcashGatewayEnabled, true);
  });
});
