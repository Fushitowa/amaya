/**
 * Pure catalog read & normalization helpers shared across storefront, POS, and tests.
 */

export function parseMenuPrice(raw) {
  const value = Number(String(raw ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(value) ? value : 0;
}

// id -> product index per products array: built once on the first lookup (O(P)), then O(1) per
// lookup until the array is replaced. React state arrays are replaced, never mutated in place, so
// the WeakMap cannot go stale, and an index is garbage-collected together with its array.
const productIndexByArray = new WeakMap();

export function findProductById(products, id) {
  if (id === null || id === undefined || Number.isNaN(id) || !Array.isArray(products)) return null;
  let index = productIndexByArray.get(products);
  if (!index) {
    index = new Map();
    for (const product of products) {
      if (product && !index.has(product.id)) index.set(product.id, product); // first match wins, like .find()
    }
    productIndexByArray.set(products, index);
  }
  return index.get(id) ?? null;
}

export function normaliseLabel(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function resolveProductSizes(product) {
  const base = parseMenuPrice(product?.price);
  const configured = Array.isArray(product?.sizes) ? product.sizes : [];
  const seen = new Set();
  const sizes = [];

  configured.forEach((size) => {
    const label = normaliseLabel(size?.label);
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    sizes.push({
      label,
      price: parseMenuPrice(size?.price),
      ingredients: Array.isArray(size?.ingredients) ? size.ingredients : [],
    });
  });

  return sizes.length ? sizes : [{ label: "Regular", price: base }];
}

// Flavors are plain labels (same price and recipe). Returns a clean, de-duplicated list; [] when none.
export function resolveProductFlavors(product) {
  const configured = Array.isArray(product?.flavors) ? product.flavors : [];
  const seen = new Set();
  const flavors = [];
  configured.forEach((entry) => {
    const label = normaliseLabel(typeof entry === "string" ? entry : entry?.label);
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    flavors.push(label);
  });
  return flavors;
}

// What staff must pick for a product: a flavor and/or a size, when there is more than one to choose from.
// Add-ons are optional extras and do not count. A single flavor is chosen automatically (`flavor`).
export function productNeedsChoice(product) {
  const sizes = Array.isArray(product?.sizes) ? resolveProductSizes(product) : [];
  const flavors = resolveProductFlavors(product);
  const chooseSize = sizes.length > 1;
  const chooseFlavor = flavors.length > 1;
  return {
    needsChoice: chooseSize || chooseFlavor,
    chooseSize,
    chooseFlavor,
    flavor: flavors.length === 1 ? flavors[0] : "",
  };
}

export function resolveProductAddons(product) {
  const configured = Array.isArray(product?.addons) ? product.addons : [];
  const seen = new Set();
  const addons = [];

  configured.forEach((addon) => {
    const label = normaliseLabel(addon?.label);
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addons.push({
      ...addon,
      label,
      price: parseMenuPrice(addon?.price),
      quantityUsed: Number(addon?.quantityUsed || 0),
      unit: addon?.unit || addon?.stockUnit || "pcs",
      stockUnit: addon?.stockUnit || "pcs",
    });
  });

  return addons;
}
