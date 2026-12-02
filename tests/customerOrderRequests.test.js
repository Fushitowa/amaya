import "./helpers/loadEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fingerprintCustomerRequest, parseCustomerRequestItems } from "../api/src/routes/orders.js";

const catalog = [
  {
    id: 17,
    name: "Pearl Milk Tea",
    category: "Milk Tea",
    image: "/api/media/menu/17",
    available: true,
    stock: 8,
    sizes: [{ label: "Regular", price: 85, stock: 5 }, { label: "Large", price: 105, stock: 2 }],
    addons: [{ label: "Pearl", price: 10 }, { label: "Cream Cheese", price: 15 }],
  },
];

describe("customer pickup request validation", () => {
  it("uses current catalog prices and snapshots the selected product details", () => {
    const parsed = parseCustomerRequestItems([
      { productId: 17, size: "Regular", quantity: 2, addons: ["Pearl"], expectedUnitPrice: 95 },
    ], catalog);

    assert.equal(parsed.subtotal, 190);
    assert.deepEqual(parsed.items[0], {
      productId: 17,
      name: "Pearl Milk Tea",
      category: "Milk Tea",
      image: "/api/media/menu/17",
      size: "Regular",
      quantity: 2,
      addons: [{ label: "Pearl", price: 10 }],
      unitPrice: 95,
      lineTotal: 190,
    });
  });

  it("accepts the regular base price for products without size options", () => {
    const parsed = parseCustomerRequestItems([
      { productId: 23, size: "Regular", quantity: 2, expectedUnitPrice: 12.5 },
    ], [{
      id: 23, name: "Base-price Snack", category: "Snacks", image: "", price: "₱12.50",
      available: true, stock: 4, sizes: [], addons: [],
    }]);

    assert.equal(parsed.subtotal, 25);
    assert.equal(parsed.items[0].unitPrice, 12.5);
    assert.equal(parsed.items[0].size, "Regular");
  });

  it("rejects stale prices, unavailable products, and quantities above size stock", () => {
    assert.throws(
      () => parseCustomerRequestItems([{ productId: 17, size: "Regular", quantity: 1, expectedUnitPrice: 80 }], catalog),
      { status: 409 },
    );
    assert.throws(
      () => parseCustomerRequestItems([{ productId: 17, size: "Large", quantity: 3 }], catalog),
      { status: 409 },
    );
    assert.throws(
      () => parseCustomerRequestItems([{ productId: 18, size: "Regular", quantity: 1 }], catalog),
      { status: 409 },
    );
  });

  it("fingerprints the normalized customer request consistently", () => {
    const common = { customerName: "Amaya Guest", customerPhone: "+639171234567", orderType: "Counter", notes: null };
    const first = fingerprintCustomerRequest({ ...common, items: [{ productId: 17, size: "Regular", quantity: 1, addons: ["Pearl", "Cream Cheese"], expectedUnitPrice: 110 }] });
    const replay = fingerprintCustomerRequest({ ...common, items: [{ productId: 17, size: "Regular", quantity: 1, addons: ["Cream Cheese", "Pearl"], expectedUnitPrice: 110 }] });
    const changed = fingerprintCustomerRequest({ ...common, items: [{ productId: 17, size: "Regular", quantity: 2, addons: ["Pearl", "Cream Cheese"], expectedUnitPrice: 110 }] });

    assert.equal(first, replay);
    assert.notEqual(first, changed);
  });
});
