import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";

const round2 = (value) => Math.round(Number(value) * 100) / 100;

// Editing an item's stock by hand must say why, and each reason must land in its own account.
// Before this, every top-up silently credited 6031 (a COGS account) and inflated profit.
describe("Inventory edit: a stock change needs a reason, and each reason books the right account", () => {
  let server;
  let admin;
  const tracker = createCleanupTracker();

  async function createItem(quantity = 1000) {
    const res = await server.requestJson("/api/inventory", {
      method: "POST",
      token: admin.token,
      body: { item: makeUniqueTag("AdjReasonItem"), category: "Ingredients", quantity, unit: "g", purchasePrice: 100, packageQuantity: 1, packageUnit: "bottle", contentsPerPackage: 1000 },
    });
    assert.equal(res.status, 201, res.text);
    tracker.inventoryItemIds.add(Number(res.data.id));
    return res.data; // ₱0.10 per g
  }

  const putBody = (item, extra) => ({
    item: item.item, category: "Ingredients", unit: "g", purchasePrice: 100, packageQuantity: 1, packageUnit: "bottle", contentsPerPackage: 1000, ...extra,
  });

  async function adjustmentLines(itemId) {
    const [rows] = await pool.execute(
      `SELECT coa.account_code, ROUND(SUM(jel.debit), 2) AS debit, ROUND(SUM(jel.credit), 2) AS credit
         FROM inventory_movements m
         JOIN journal_entries je ON je.inventory_movement_id = m.id
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE m.inventory_item_id = ? AND m.movement_type = 'adjustment'
        GROUP BY coa.account_code`,
      [itemId],
    );
    return Object.fromEntries(rows.map((row) => [row.account_code, { debit: round2(row.debit), credit: round2(row.credit) }]));
  }

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin" });
  });

  after(async () => {
    try {
      const invIds = [...tracker.inventoryItemIds];
      if (invIds.length > 0) {
        const marks = invIds.map(() => "?").join(",");
        const [movRows] = await pool.execute(`SELECT id FROM inventory_movements WHERE inventory_item_id IN (${marks})`, invIds);
        const movIds = movRows.map((row) => Number(row.id));
        if (movIds.length > 0) {
          const movMarks = movIds.map(() => "?").join(",");
          const [jeRows] = await pool.execute(`SELECT id FROM journal_entries WHERE inventory_movement_id IN (${movMarks})`, movIds);
          const jeIds = jeRows.map((row) => Number(row.id));
          if (jeIds.length > 0) {
            const jeMarks = jeIds.map(() => "?").join(",");
            await pool.execute(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${jeMarks})`, jeIds);
            await pool.execute(`DELETE FROM journal_entries WHERE id IN (${jeMarks})`, jeIds);
          }
        }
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

  it("refuses a quantity change with no reason and leaves the stock unchanged", async () => {
    const item = await createItem();
    const res = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 1500 }) });
    assert.equal(res.status, 400, res.text);
    assert.match(res.text, /why the stock amount changed/i);
    const [[row]] = await pool.execute("SELECT quantity FROM inventory_items WHERE id = ?", [item.id]);
    assert.equal(Number(row.quantity), 1000, "the failed edit must roll back");
  });

  it("stock added by the owner goes to 3010 owner's capital, never COGS", async () => {
    const item = await createItem();
    const res = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 1500, adjustmentReason: "owner_stock" }) });
    assert.equal(res.status, 200, res.text);
    const lines = await adjustmentLines(item.id);
    assert.deepEqual(lines["1050"], { debit: 50, credit: 0 });
    assert.deepEqual(lines["3010"], { debit: 0, credit: 50 });
    assert.equal(lines["6031"], undefined, "a top-up is not a recount overage");
  });

  it("a stock count correction stays in 6031", async () => {
    const item = await createItem();
    const res = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 900, adjustmentReason: "count_correction" }) });
    assert.equal(res.status, 200, res.text);
    const lines = await adjustmentLines(item.id);
    assert.deepEqual(lines["6031"], { debit: 10, credit: 0 });
  });

  it("spoiled stock goes to 6030 and cannot raise the amount", async () => {
    const item = await createItem();
    const up = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 1100, adjustmentReason: "spoiled" }) });
    assert.equal(up.status, 400, up.text);
    const down = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 800, adjustmentReason: "spoiled" }) });
    assert.equal(down.status, 200, down.text);
    const lines = await adjustmentLines(item.id);
    assert.deepEqual(lines["6030"], { debit: 20, credit: 0 });
  });

  it("a price-only correction re-values stock against 3010 and never touches profit accounts", async () => {
    const item = await createItem();
    // ₱100 -> ₱150 per 1000 g on 1000 g in stock: value +₱50.00, no reason needed
    const res = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 1000, purchasePrice: 150 }) });
    assert.equal(res.status, 200, res.text);
    const lines = await adjustmentLines(item.id);
    assert.deepEqual(lines["3010"], { debit: 0, credit: 50 });
    assert.equal(lines["6031"], undefined);
    assert.equal(lines["6030"], undefined);
  });

  it("changing the unit without restating the pack contents is refused", async () => {
    const item = await createItem();
    const res = await server.requestJson(`/api/inventory/${item.id}`, { method: "PUT", token: admin.token, body: putBody(item, { quantity: 1000, unit: "kg" }) });
    assert.equal(res.status, 400, res.text);
    assert.match(res.text, /changed the unit/i);
  });
});
