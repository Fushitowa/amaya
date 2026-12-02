import "./helpers/loadEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../api/src/database.js";
import { normalizeFlavorLabels } from "../api/src/routes/menu.js";
import { createCleanupTracker, makeUniqueTag, startTestServer } from "./helpers/testServer.js";
import { productNeedsChoice, resolveProductFlavors } from "../src/utils/menuCatalogHelpers.js";

describe("Flavor labels: normalizeFlavorLabels", () => {
  it("trims names and keeps the order they were typed", () => {
    assert.deepEqual(normalizeFlavorLabels(["  Strawberry ", "Mango"]), ["Strawberry", "Mango"]);
  });

  it("treats a missing or empty list as no flavors", () => {
    assert.deepEqual(normalizeFlavorLabels(null), []);
    assert.deepEqual(normalizeFlavorLabels(""), []);
    assert.deepEqual(normalizeFlavorLabels([]), []);
  });

  it("rejects blanks, duplicates in any letter case, long names and non-lists", () => {
    assert.throws(() => normalizeFlavorLabels(["Mango", "  "]), /needs a name/);
    assert.throws(() => normalizeFlavorLabels(["Mango", "mango"]), /listed twice/);
    assert.throws(() => normalizeFlavorLabels(["x".repeat(81)]), /80 characters/);
    assert.throws(() => normalizeFlavorLabels(Array.from({ length: 21 }, (_, i) => `F${i}`)), /up to 20/);
    assert.throws(() => normalizeFlavorLabels("Mango"), /list of names/);
  });
});

describe("Flavors in the admin and POS helpers", () => {
  it("resolveProductFlavors cleans and de-duplicates, and tolerates products without flavors", () => {
    assert.deepEqual(resolveProductFlavors({ flavors: [" Taro ", "taro", "", "Chocolate"] }), ["Taro", "Chocolate"]);
    assert.deepEqual(resolveProductFlavors({}), []);
    assert.deepEqual(resolveProductFlavors(null), []);
  });
});

describe("Staff POS: does clicking a product open the choice window? (productNeedsChoice)", () => {
  const sizes = (...labels) => labels.map((label, i) => ({ label, price: 10 + i }));

  it("adds straight away when there is nothing to choose", () => {
    assert.equal(productNeedsChoice({ price: "₱55.00", sizes: sizes("Regular") }).needsChoice, false);
    assert.equal(productNeedsChoice({ price: "₱55.00" }).needsChoice, false, "a product with no sizes list is one size");
    assert.equal(productNeedsChoice({ sizes: sizes("12 oz"), addons: [{ label: "Pearl", price: 10 }] }).needsChoice, false, "add-ons alone are not a choice");
  });

  it("opens for more than one size", () => {
    const result = productNeedsChoice({ sizes: sizes("80 gm", "160 gm", "320 gm") });
    assert.deepEqual([result.needsChoice, result.chooseSize, result.chooseFlavor], [true, true, false]);
  });

  it("opens for more than one flavor, even with a single size", () => {
    const result = productNeedsChoice({ sizes: sizes("12 oz"), flavors: ["Taro", "Chocolate"] });
    assert.deepEqual([result.needsChoice, result.chooseSize, result.chooseFlavor], [true, false, true]);
  });

  it("opens for flavors and sizes together", () => {
    const result = productNeedsChoice({ sizes: sizes("8 oz", "12 oz"), flavors: ["Strawberry", "Mango"] });
    assert.deepEqual([result.chooseSize, result.chooseFlavor], [true, true]);
  });

  it("uses a single flavor automatically without opening", () => {
    const result = productNeedsChoice({ sizes: sizes("12 oz"), flavors: ["Mango"] });
    assert.equal(result.needsChoice, false);
    assert.equal(result.flavor, "Mango");
  });
});

describe("Product flavors (menu API and POST /api/orders)", () => {
  let server;
  const tracker = createCleanupTracker();
  const tag = makeUniqueTag("Flavor");
  let admin;
  let staff;
  let milkId;
  let fruityId;
  let plainId;

  before(async () => {
    server = await startTestServer();
    admin = await tracker.createUser({ role: "admin" });
    staff = await tracker.createUser({ role: "staff" });

    const inv = await server.requestJson("/api/inventory", {
      method: "POST",
      token: admin.token,
      body: { item: `Flavor Milk ${tag}`, category: "Syrups & Purees", quantity: 5000, unit: "ml", purchasePrice: 500, packageQuantity: 1, contentsPerPackage: 5000 },
    });
    assert.equal(inv.status, 201, JSON.stringify(inv.data));
    milkId = Number(inv.data.id);
    tracker.inventoryItemIds.add(milkId);

    const [cat] = await pool.execute("INSERT INTO menu_categories (name, operational_family) VALUES (?, 'general')", [`FlavorDrinks_${tag}`]);
    tracker.menuCategoryIds.add(Number(cat.insertId));

    const recipe = [{ inventoryItemId: milkId, name: `Flavor Milk ${tag}`, quantityUsed: 100, unit: "ml", stockUnit: "ml" }];
    const fruity = await server.requestJson("/api/menu", {
      method: "POST",
      token: admin.token,
      body: {
        name: `Flavor Fruity ${tag}`,
        category: `FlavorDrinks_${tag}`,
        price: "40.00",
        flavors: ["Strawberry", "Mango"],
        sizes: [{ label: "12 oz", price: 40, ingredients: recipe }],
        ingredients: recipe,
      },
    });
    assert.equal(fruity.status, 201, JSON.stringify(fruity.data));
    fruityId = Number(fruity.data.id);
    tracker.productIds.add(fruityId);

    const plain = await server.requestJson("/api/menu", {
      method: "POST",
      token: admin.token,
      body: { name: `Flavor Plain ${tag}`, category: `FlavorDrinks_${tag}`, price: "30.00", sizes: [{ label: "Regular", price: 30, ingredients: recipe }], ingredients: recipe },
    });
    assert.equal(plain.status, 201, JSON.stringify(plain.data));
    plainId = Number(plain.data.id);
    tracker.productIds.add(plainId);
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

  const getProduct = async (id) => {
    const res = await server.requestJson("/api/menu?all=true", { token: admin.token });
    assert.equal(res.status, 200);
    return res.data.find((product) => Number(product.id) === id);
  };
  const placeOrder = (productId, extra = {}) =>
    server.requestJson("/api/orders", {
      method: "POST",
      token: staff.token,
      body: { type: "Takeout", paymentMethod: "Cash", items: [{ productId, size: productId === plainId ? "Regular" : "12 oz", quantity: 1, ...extra }] },
    });

  it("saves flavors in order and returns them with the product", async () => {
    assert.deepEqual((await getProduct(fruityId)).flavors, ["Strawberry", "Mango"]);
    assert.deepEqual((await getProduct(plainId)).flavors, [], "a product without flavors returns an empty list");
  });

  it("keeps flavors when an edit does not mention them, and replaces or clears them when it does", async () => {
    const current = await getProduct(fruityId);
    const base = { name: current.name, category: current.category, price: "40.00", sizes: [{ label: "12 oz", price: 40, ingredients: [{ inventoryItemId: milkId, name: `Flavor Milk ${tag}`, quantityUsed: 100, unit: "ml", stockUnit: "ml" }] }] };

    const untouched = await server.requestJson(`/api/menu/${fruityId}`, { method: "PUT", token: admin.token, body: base });
    assert.equal(untouched.status, 200, JSON.stringify(untouched.data));
    assert.deepEqual((await getProduct(fruityId)).flavors, ["Strawberry", "Mango"]);

    const replaced = await server.requestJson(`/api/menu/${fruityId}`, { method: "PUT", token: admin.token, body: { ...base, flavors: ["Mango", "Blueberry"] } });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
    assert.deepEqual((await getProduct(fruityId)).flavors, ["Mango", "Blueberry"]);

    const dup = await server.requestJson(`/api/menu/${fruityId}`, { method: "PUT", token: admin.token, body: { ...base, flavors: ["Mango", "mango"] } });
    assert.equal(dup.status, 400);
    assert.deepEqual((await getProduct(fruityId)).flavors, ["Mango", "Blueberry"], "a rejected save changes nothing");

    const restored = await server.requestJson(`/api/menu/${fruityId}`, { method: "PUT", token: admin.token, body: { ...base, flavors: ["Strawberry", "Mango"] } });
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
  });

  it("stores the chosen flavor on the order line (any letter case) and returns it", async () => {
    const res = await placeOrder(fruityId, { flavor: "mango" });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.items[0].flavor, "Mango", "the menu's spelling is saved");
    const [[row]] = await pool.execute(
      "SELECT oi.flavor_label FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.order_number = ?",
      [res.data.id],
    );
    assert.equal(row.flavor_label, "Mango");
  });

  it("makes staff choose a flavor when the product has flavors", async () => {
    const res = await placeOrder(fruityId);
    assert.equal(res.status, 400);
    assert.match(String(res.data?.message || res.data?.error || JSON.stringify(res.data)), /Choose a flavor/);
  });

  it("rejects a flavor the product does not have", async () => {
    const unknown = await placeOrder(fruityId, { flavor: "Durian" });
    assert.equal(unknown.status, 400);
    const onPlain = await placeOrder(plainId, { flavor: "Mango" });
    assert.equal(onPlain.status, 400);
  });

  it("still orders a product without flavors exactly as before", async () => {
    const res = await placeOrder(plainId);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.items[0].flavor, null);
  });
});
