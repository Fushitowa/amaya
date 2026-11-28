import "./helpers/loadEnv.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toProduct } from "../api/src/routes/menu.js";
import { groupRowsByKey } from "../api/src/utils/grouping.js";
import { groupRowsByKey as ordersGroupRowsByKey } from "../api/src/services/ordersQueryService.js";
import { groupRowsByKey as reportsGroupRowsByKey } from "../api/src/services/reportsQueryService.js";

// listProducts now hands toProduct only each product's own rows (grouped once) instead of every row.
// That is only safe if toProduct gives the same answer either way, which is what this checks.
function catalogRows(productCount) {
  const products = [];
  const sizes = [];
  const addons = [];
  const ingredients = [];
  const sizeIngredients = [];
  const inventory = (id, quantity) => ({
    inventory_item_id: id, name: `Ingredient ${id}`, inventory_unit: "g", inventory_quantity: quantity, maximum_stock: 10000, unit_cost: 0.25 + (id % 7) / 10,
  });
  let sizeId = 500;
  for (let id = 1; id <= productCount; id += 1) {
    const nonRecipe = id % 5 === 0;
    products.push({
      id, name: `Drink ${id}`, category: id % 2 ? "Coffee" : "Tea", base_price: "120.00", cost_price: nonRecipe ? "35.00" : "0.00",
      stock_quantity: 40 + id, image_url: null, updated_at: new Date(0), description: "", is_available: 1, is_featured: 0,
    });
    for (const [index, label] of ["Regular (12 oz)", "Large (16 oz)"].entries()) {
      sizeId += 1;
      sizes.push({ product_id: id, id: sizeId, label, price: String(120 + index * 15) });
      if (label.startsWith("Large") && !nonRecipe && id % 2 === 0) {
        for (let k = 0; k < 4; k += 1) sizeIngredients.push({ product_size_id: sizeId, quantity_used: 14, unit: "g", ...inventory(100 + ((id + k) % 40), 900) });
      }
    }
    if (!nonRecipe) {
      for (let k = 0; k < 5; k += 1) ingredients.push({ product_id: id, quantity_used: 10, unit: "g", ...inventory(100 + ((id + k) % 40), 50 * k) });
    }
    for (const [index, label] of ["Pearl", "Oat Milk"].entries()) {
      addons.push({ product_id: id, label, price: String(10 + index * 5), inventory_item_id: 900 + index, quantity_used: 1, usage_unit: "pcs", inventory_unit: "pcs", inventory_quantity: 30, maximum_stock: 100, unit_cost: 3 });
    }
  }
  return { products, sizes, addons, ingredients, sizeIngredients };
}

describe("Menu row grouping", () => {
  for (const [label, args] of [["staff view", [true, false, 0.3, "url"]], ["admin view", [true, true, 0.3, "url"]], ["public view", [false, false, 0.3, null]]]) {
    it(`toProduct gives the same product from its own rows as from every row (${label})`, () => {
      const { products, sizes, addons, ingredients, sizeIngredients } = catalogRows(24);
      const sizesByProduct = groupRowsByKey(sizes, "product_id");
      const addonsByProduct = groupRowsByKey(addons, "product_id");
      const ingredientsByProduct = groupRowsByKey(ingredients, "product_id");
      const sizeIngredientsBySize = groupRowsByKey(sizeIngredients, "product_size_id");
      for (const product of products) {
        const ownSizes = sizesByProduct.get(product.id) || [];
        const grouped = toProduct(
          product,
          ownSizes,
          addonsByProduct.get(product.id) || [],
          ingredientsByProduct.get(product.id) || [],
          ownSizes.flatMap((size) => sizeIngredientsBySize.get(size.id) || []),
          ...args,
        );
        assert.deepEqual(grouped, toProduct(product, sizes, addons, ingredients, sizeIngredients, ...args), `product ${product.id}`);
      }
    });
  }

  it("groupRowsByKey keeps row order, keys by number, and is one shared function", () => {
    const rows = [{ order_id: "2", n: 1 }, { order_id: 1, n: 2 }, { order_id: 2, n: 3 }];
    const grouped = groupRowsByKey(rows, "order_id");
    assert.deepEqual(grouped.get(2).map((row) => row.n), [1, 3]);
    assert.deepEqual(grouped.get(1).map((row) => row.n), [2]);
    assert.equal(ordersGroupRowsByKey, groupRowsByKey);
    assert.equal(reportsGroupRowsByKey, groupRowsByKey);
  });
});
