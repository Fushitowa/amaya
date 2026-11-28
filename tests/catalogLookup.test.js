import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findProductById } from "../src/utils/menuCatalogHelpers.js";

// findProductById keeps an id index per products array. It must answer exactly what the old
// linear `.find((product) => product.id === id) || null` answered.
const linearFind = (products, id) => {
  if (id === null || id === undefined) return null;
  return (products || []).find((product) => product.id === id) || null;
};

describe("findProductById (indexed)", () => {
  const products = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, name: `Drink ${i + 1}` }));

  it("returns the same product as a linear find for present and missing ids", () => {
    for (const id of [1, 2, 150, 300, 301, 0, -1, "5", 5.5]) {
      assert.equal(findProductById(products, id), linearFind(products, id), `id ${id}`);
    }
  });

  it("keeps the first match when ids repeat, like .find()", () => {
    const first = { id: 7, name: "first" };
    const list = [{ id: 1 }, first, { id: 7, name: "second" }];
    assert.equal(findProductById(list, 7), first);
  });

  it("returns null for null, undefined and NaN ids and for a missing products list", () => {
    assert.equal(findProductById(products, null), null);
    assert.equal(findProductById(products, undefined), null);
    assert.equal(findProductById(products, Number.NaN), null);
    assert.equal(findProductById(null, 1), null);
    assert.equal(findProductById(undefined, 1), null);
  });

  it("indexes each array separately, so a replaced array never answers from a stale index", () => {
    const before = [{ id: 1, name: "old" }];
    assert.equal(findProductById(before, 1).name, "old");
    const after = [{ id: 1, name: "new" }, { id: 2, name: "added" }];
    assert.equal(findProductById(after, 1).name, "new");
    assert.equal(findProductById(after, 2).name, "added");
    assert.equal(findProductById(before, 2), null);
  });

  it("skips empty slots instead of throwing", () => {
    const list = [null, undefined, { id: 3 }];
    assert.deepEqual(findProductById(list, 3), { id: 3 });
  });
});
