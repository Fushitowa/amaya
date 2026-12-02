import { Router } from "express";
import pool from "../database.js";
import { httpError, optionalAuth, requireAuth, requireRole } from "../middleware/auth.js";
import { calculateLineCost, DEFAULT_TARGET_FOOD_COST, normalizeTargetFoodCost, summarizeCosting } from "../utils/costing.js";
import { toInventoryQuantity } from "../utils/inventoryUnits.js";
import { groupRowsByKey } from "../utils/grouping.js";
import { parsePositiveIntId, validateImageUrl } from "../utils/validation.js";
import { recordArchiveAudit } from "./archive.js";
import { resolveMediaUrl } from "./media.js";

const router = Router();
const toMoney = (value, label) => {
  const clean = typeof value === "string" ? value.replace(/[^0-9.]/g, "") : value;
  const amount = clean === "" ? Number.NaN : Number(clean);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1000000) throw httpError(400, `${label} must be a valid non-negative price.`);
  return amount.toFixed(2);
};
const idFrom = (value) => parsePositiveIntId(value, "menu item ID");
const explainPackedUnit = (name, value, fieldName) => {
	const match = String(value || "").trim().match(/^(\d+(?:\.\d+)?)\s*([a-z].*)$/i);
	if (!match) return null;
	if (fieldName === "stock") {
		return `For “${name}”, the Inventory stock unit is “${value}”. Edit the inventory item and enter ${match[1]} as its stock quantity and “${match[2]}” as its unit.`;
	}
	return `For “${name}”, put ${match[1]} in Amount per serving and “${match[2]}” in Recipe unit. Keep the amount and unit in separate fields.`;
};

export function toProduct(
  row,
  sizes,
  addons,
  ingredients,
  sizeIngredients,
  includeInventory,
  includeCost = includeInventory,
  targetFoodCost = DEFAULT_TARGET_FOOD_COST,
  mediaMode = null,
  flavors = [],
) {
  const showInventory = Boolean(includeInventory);
  const showCost = Boolean(includeCost);
  const rowCostPrice = Number(row.cost_price || 0);
  const mapIngredient = (entry) => {
    const line = showCost
      ? calculateLineCost(entry.quantity_used, entry.unit || entry.inventory_unit, entry.inventory_unit, entry.unit_cost)
      : null;
    return {
      inventoryItemId: Number(entry.inventory_item_id),
      name: entry.name,
      quantityUsed: entry.quantity_used == null ? null : Number(entry.quantity_used),
      unit: entry.unit || entry.inventory_unit,
      stockUnit: entry.inventory_unit,
      quantityInStockUnit: entry.quantity_used == null ? null : toInventoryQuantity(entry.quantity_used, entry.unit || entry.inventory_unit, entry.inventory_unit),
      ...(showInventory ? {
        inventoryQuantity: Number(entry.inventory_quantity),
        maximumStock: entry.maximum_stock == null ? null : Number(entry.maximum_stock),
      } : {}),
      ...(showCost ? {
        unitCost: Number(entry.unit_cost || 0),
        lineCost: line.cost,
        costComplete: line.complete,
      } : {}),
    };
  };
  // Servings a recipe can still make from live inventory (the scarcest ingredient decides).
  const recipeServings = (rows) => Math.min(...rows.map((entry) => {
    const perServing = toInventoryQuantity(entry.quantity_used, entry.unit || entry.inventory_unit, entry.inventory_unit);
    const available = Number(entry.inventory_quantity || 0);
    return perServing && perServing > 0 ? Math.max(0, Math.floor((available + 1e-9) / perServing)) : 0;
  }));
  const rawIngredients = ingredients.filter((entry) => Number(entry.product_id) === Number(row.id));
  const productIngredients = rawIngredients.map(mapIngredient);
  const productSizes = sizes
    .filter((entry) => Number(entry.product_id) === Number(row.id))
    .map((size) => {
      // A size with its own rows uses them exclusively (same rule as orders.js); a size with none uses the base recipe.
      const ownRows = sizeIngredients.filter((entry) => Number(entry.product_size_id) === Number(size.id));
      const recipeRows = ownRows.length ? ownRows : rawIngredients;
      const recipes = ownRows.length ? ownRows.map(mapIngredient) : productIngredients;
      let sizeCostSummary = null;
      if (showCost) {
        if (recipes.length > 0) {
          sizeCostSummary = summarizeCosting(
            size.price,
            recipes.map((recipe) => ({ cost: recipe.lineCost, complete: recipe.costComplete })),
            targetFoodCost,
          );
        } else if (rowCostPrice > 0) {
          sizeCostSummary = summarizeCosting(
            size.price,
            [{ cost: rowCostPrice, complete: true }],
            targetFoodCost,
          );
        } else {
          sizeCostSummary = summarizeCosting(size.price, [], targetFoodCost);
        }
      }
      return {
        label: size.label,
        price: Number(size.price),
        stock: recipeRows.length ? recipeServings(recipeRows) : Number(row.stock_quantity),
        ingredients: showInventory ? recipes : [],
        ...(sizeCostSummary ? sizeCostSummary : {}),
      };
    });
  const primarySize =
    productSizes.find(
      (s) =>
        String(s.label || "")
          .replace(/\s*\(\s*\d+(?:\.\d+)?\s*(?:fl\s*)?oz\s*\)\s*$/i, "")
          .trim()
          .toLowerCase() === "regular",
    ) || productSizes[0];
  const effectiveStock = productSizes.length
    ? Math.max(...productSizes.map((s) => s.stock))
    : rawIngredients.length ? recipeServings(rawIngredients) : Number(row.stock_quantity);
  let baseCostSummary = null;
  if (showCost) {
    if (rawIngredients.length > 0) {
      baseCostSummary = summarizeCosting(
        row.base_price,
        productIngredients.map((r) => ({ cost: r.lineCost, complete: r.costComplete })),
        targetFoodCost,
      );
    } else if (rowCostPrice > 0) {
      baseCostSummary = summarizeCosting(
        row.base_price,
        [{ cost: rowCostPrice, complete: true }],
        targetFoodCost,
      );
    }
  }
  const activeCostSummary = primarySize || baseCostSummary;
  const effectiveBaseIngredients = productIngredients.length > 0 ? productIngredients : (primarySize?.ingredients || []);
  return {
    id: Number(row.id),
    name: row.name,
    category: row.category || "Uncategorized",
    price: `₱${Number(row.base_price).toFixed(2)}`,
    image: mediaMode === "url" ? resolveMediaUrl("menu", row.id, row.image_url, row.updated_at) : (row.image_url || ""),
    description: row.description || "",
    stock: effectiveStock,
    available: Boolean(row.is_available),
    featured: Boolean(row.is_featured),
    ...(showCost ? {
      costPrice: rowCostPrice,
      cost: activeCostSummary?.cost ?? 0,
      costComplete: Boolean(activeCostSummary?.costComplete),
      grossProfit: activeCostSummary?.grossProfit ?? null,
      margin: activeCostSummary?.margin ?? null,
      foodCostPercent: activeCostSummary?.foodCostPercent ?? null,
      suggestedPrice: activeCostSummary?.suggestedPrice ?? null,
    } : {}),
    sizes: productSizes,
    // Flavors are plain labels: every flavor shares the size's price and recipe.
    flavors: flavors.filter((entry) => Number(entry.product_id) === Number(row.id)).map((entry) => entry.label),
    addons: addons.filter((entry) => Number(entry.product_id) === Number(row.id)).map((entry) => {
      const addonLine = showCost
        ? calculateLineCost(entry.quantity_used, entry.usage_unit || entry.inventory_unit, entry.inventory_unit, entry.unit_cost)
        : null;
      const addonSummary = showCost ? summarizeCosting(entry.price, [addonLine], targetFoodCost) : null;
      return {
        label: entry.label,
        price: Number(entry.price),
        ...(showInventory && entry.inventory_item_id != null ? { inventoryItemId: Number(entry.inventory_item_id) } : {}),
        quantityUsed: entry.quantity_used == null ? null : Number(entry.quantity_used),
        unit: entry.usage_unit || entry.inventory_unit || "pcs",
        stockUnit: entry.inventory_unit || "pcs",
        quantityInStockUnit: entry.quantity_used == null ? null : toInventoryQuantity(entry.quantity_used, entry.usage_unit || entry.inventory_unit, entry.inventory_unit),
        ...(showInventory ? {
          inventoryQuantity: Number(entry.inventory_quantity || 0),
          maximumStock: entry.maximum_stock == null ? null : Number(entry.maximum_stock),
        } : {}),
        ...(showCost ? {
          unitCost: Number(entry.unit_cost || 0),
          cost: addonSummary.cost,
          costComplete: addonSummary.costComplete,
          grossProfit: addonSummary.grossProfit,
          margin: addonSummary.margin,
        } : {}),
      };
    }),
    ingredients: showInventory ? effectiveBaseIngredients : [],
  };
}

// db defaults to the shared pool; tests pass a transaction connection.
export async function listProducts(
  includeUnavailable = false,
  includeInventory = false,
  db = pool,
  includeCost = includeInventory,
  { productId = null, mediaMode = null } = {},
) {
  const conditions = ["p.is_archived = FALSE"];
  const params = [];
  if (!includeUnavailable) conditions.push("p.is_available = TRUE");
  if (productId != null) {
    conditions.push("p.id = ?");
    params.push(Number(productId));
  }
  const [products] = await db.execute(
    `SELECT p.*, c.name AS category
       FROM menu_products p LEFT JOIN menu_categories c ON c.id = p.category_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY p.display_order, p.name`,
    params,
  );
  if (!products.length) return [];
  let targetFoodCost = DEFAULT_TARGET_FOOD_COST;
  if (includeCost) {
    try {
      const [[settingsRow]] = await db.execute("SELECT target_food_cost FROM business_settings WHERE id = 1 LIMIT 1");
      targetFoodCost = normalizeTargetFoodCost(settingsRow?.target_food_cost);
    } catch {
      targetFoodCost = DEFAULT_TARGET_FOOD_COST;
    }
  }
  const ids = products.map((product) => product.id);
  const marks = ids.map(() => "?").join(",");
  const [addonResult, ingredientResult, sizeResult, flavorResult] = await Promise.all([
    db.execute(`SELECT pa.product_id, pa.label, pa.price, pa.inventory_item_id, pa.quantity_used, pa.usage_unit, i.unit AS inventory_unit, i.quantity AS inventory_quantity, i.maximum_stock, i.unit_cost FROM product_addons pa LEFT JOIN inventory_items i ON i.id = pa.inventory_item_id WHERE pa.product_id IN (${marks}) ORDER BY pa.display_order, pa.id`, ids),
    db.execute(`SELECT pi.product_id, pi.inventory_item_id, pi.quantity_used, pi.unit, i.name, i.unit AS inventory_unit, i.quantity AS inventory_quantity, i.maximum_stock, i.unit_cost FROM product_ingredients pi JOIN inventory_items i ON i.id = pi.inventory_item_id WHERE pi.product_id IN (${marks}) ORDER BY pi.id`, ids),
    db.execute(`SELECT ps.product_id, ps.id, ps.label, ps.price FROM product_sizes ps WHERE ps.product_id IN (${marks}) ORDER BY ps.display_order, ps.id`, ids),
    db.execute(`SELECT pf.product_id, pf.label FROM product_flavors pf WHERE pf.product_id IN (${marks}) ORDER BY pf.display_order, pf.id`, ids),
  ]);
  const flavorRows = flavorResult[0];
  const addonRows = addonResult[0];
  const ingredientRows = ingredientResult[0];
  const sizeRows = sizeResult[0];
  const sizeIds = sizeRows.map((size) => size.id);
  let sizeIngredients = [];
  if (sizeIds.length) {
    const sizeMarks = sizeIds.map(() => "?").join(",");
    const [rows] = await db.execute(
      `SELECT psi.product_size_id, psi.inventory_item_id, psi.quantity_used, psi.unit,
              i.name, i.unit AS inventory_unit, i.quantity AS inventory_quantity, i.maximum_stock, i.unit_cost
         FROM product_size_ingredients psi JOIN inventory_items i ON i.id = psi.inventory_item_id
        WHERE psi.product_size_id IN (${sizeMarks}) ORDER BY psi.id`, sizeIds,
    );
    sizeIngredients = rows;
  }
  // Hand each product only its own rows. toProduct filters what it is given by product / size id,
  // so passing every row made each product rescan the whole catalog: O(P^2) for P products.
  const sizesByProduct = groupRowsByKey(sizeRows, "product_id");
  const addonsByProduct = groupRowsByKey(addonRows, "product_id");
  const flavorsByProduct = groupRowsByKey(flavorRows, "product_id");
  const ingredientsByProduct = groupRowsByKey(ingredientRows, "product_id");
  const sizeIngredientsBySize = groupRowsByKey(sizeIngredients, "product_size_id");
  return products.map((product) => {
    const ownSizes = sizesByProduct.get(Number(product.id)) || [];
    return toProduct(
      product,
      ownSizes,
      addonsByProduct.get(Number(product.id)) || [],
      ingredientsByProduct.get(Number(product.id)) || [],
      ownSizes.flatMap((size) => sizeIngredientsBySize.get(Number(size.id)) || []),
      includeInventory,
      includeCost,
      targetFoodCost,
      mediaMode,
      flavorsByProduct.get(Number(product.id)) || [],
    );
  });
}

function normalizeRecipeEntries(entries, description) {
  return (Array.isArray(entries) ? entries : []).map((ingredient) => {
    const rawInventoryItemId = ingredient?.inventoryItemId;
    const parsedInventoryItemId = rawInventoryItemId != null && rawInventoryItemId !== "" ? Number(rawInventoryItemId) : null;
    const inventoryItemId = Number.isSafeInteger(parsedInventoryItemId) && parsedInventoryItemId > 0 ? parsedInventoryItemId : null;
    const name = String(ingredient?.name || ingredient?.item || "").trim();
    const rawQuantity = String(ingredient?.quantityUsed ?? "").trim();
    const attachedAmount = rawQuantity.match(/^(\d+(?:\.\d+)?)\s*([a-z].*)$/i);
    if (attachedAmount) throw httpError(400, `For “${name || "this ingredient"}”, enter only ${attachedAmount[1]} in Amount per serving and “${attachedAmount[2]}” in Recipe unit.`);
    const quantityUsed = Number(ingredient?.quantityUsed);
    const unit = String(ingredient?.unit || "pcs").trim();
    const stockUnit = String(ingredient?.stockUnit || unit).trim();
    const packedUnitError = explainPackedUnit(name || "this ingredient", unit, "recipe")
      || explainPackedUnit(name || "this ingredient", stockUnit, "stock");
    if (packedUnitError) throw httpError(400, packedUnitError);
    if (!name || name.length > 160 || !unit || unit.length > 40 || !stockUnit || stockUnit.length > 40
      || !Number.isFinite(quantityUsed) || quantityUsed <= 0 || quantityUsed > 100000
      || Number(quantityUsed.toFixed(6)) !== quantityUsed) {
      throw httpError(400, `${description} needs a name, stock unit, recipe unit, and positive amount up to 100,000 with at most 6 decimal places.`);
    }
    return { inventoryItemId, name, unit, stockUnit, quantityUsed };
  });
}


function assertNoDuplicateRecipeNames(entries, description) {
  if (new Set(entries.map((entry) => entry.name.toLocaleLowerCase())).size !== entries.length) {
    throw httpError(400, `${description} ingredient names can only appear once.`);
  }
}

const MAX_FLAVORS = 20;
const MAX_FLAVOR_LENGTH = 80;

// Trims, rejects blanks and duplicates (ignoring upper/lower case), and keeps the order the admin typed.
export function normalizeFlavorLabels(rawFlavors) {
  if (rawFlavors == null || rawFlavors === "") return [];
  if (!Array.isArray(rawFlavors)) throw httpError(400, "Flavors must be a list of names.");
  if (rawFlavors.length > MAX_FLAVORS) throw httpError(400, `A menu item can have up to ${MAX_FLAVORS} flavors.`);
  const seen = new Set();
  return rawFlavors.map((entry) => {
    const label = String(typeof entry === "string" ? entry : entry?.label ?? "").trim();
    if (!label) throw httpError(400, "Each flavor needs a name.");
    if (label.length > MAX_FLAVOR_LENGTH) throw httpError(400, `Flavor names can be up to ${MAX_FLAVOR_LENGTH} characters.`);
    const key = label.toLocaleLowerCase();
    if (seen.has(key)) throw httpError(400, `The flavor “${label}” is listed twice.`);
    seen.add(key);
    return label;
  });
}

export async function saveProduct(connection, body, id = null) {
  const name = String(body?.name || "").trim();
  const category = String(body?.category || "").trim();
  const description = String(body?.description || "").trim();
  if (!name || name.length > 160 || !category || category.length > 100) throw httpError(400, "Product name and category are required.");
  const basePrice = toMoney(body.basePrice ?? body.price, "Product price");
  const hasCostInput = body?.costPrice !== undefined || body?.cost_price !== undefined;
  const rawCost = body?.costPrice ?? body?.cost_price;
  const parsedCostPrice = hasCostInput
    ? (rawCost === "" || rawCost == null ? "0.00" : toMoney(rawCost, "Product cost price"))
    : null;
  const stock = Number(body.stock ?? 0);
  if (!Number.isSafeInteger(stock) || stock < 0) throw httpError(400, "Stock must be a non-negative whole number.");
  const image = validateImageUrl(body.image, { label: "Product image", undefinedAs: null }) ?? null;

  const [categoryRows] = await connection.execute(
    "SELECT id, name, operational_family AS operationalFamily FROM menu_categories WHERE LOWER(name) = LOWER(?) LIMIT 1",
    [category],
  );
  if (!categoryRows.length) {
    throw httpError(400, `Menu category "${category}" does not exist. Please choose an existing category or create it in Categories first.`);
  }
  const categoryId = categoryRows[0].id;
  const operationalFamily = categoryRows[0].operationalFamily || "general";
  let productId = id;
  if (id == null) {
    const costPrice = parsedCostPrice ?? "0.00";
    const [result] = await connection.execute(
      `INSERT INTO menu_products (category_id, name, description, image_url, base_price, cost_price, stock_quantity, is_available, is_featured)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [categoryId, name, description || null, image, basePrice, costPrice, stock, body.available !== false, Boolean(body.featured)],
    );
    productId = result.insertId;
  } else {
    const [existing] = await connection.execute(
      "SELECT id, cost_price, image_url FROM menu_products WHERE id = ? AND is_archived = FALSE FOR UPDATE",
      [id],
    );
    if (!existing.length) throw httpError(404, "Menu item not found.");
    const effectiveCostPrice = parsedCostPrice !== null ? parsedCostPrice : existing[0].cost_price;
    const isSelfMediaProxyUrl = typeof image === "string" && image.startsWith(`/api/media/menu/${Number(id)}`);
    const effectiveImage = isSelfMediaProxyUrl ? existing[0].image_url : image;
    await connection.execute(
      `UPDATE menu_products SET category_id = ?, name = ?, description = ?, image_url = ?, base_price = ?, cost_price = ?, stock_quantity = ?, is_available = ?, is_featured = ? WHERE id = ?`,
      [categoryId, name, description || null, effectiveImage, basePrice, effectiveCostPrice, stock, body.available !== false, Boolean(body.featured), id],
    );
  }

  const rawSizes = Array.isArray(body.sizes) && body.sizes.length ? body.sizes : [{ label: "Regular", price: basePrice }];
  const sizes = rawSizes.map((size) => {
    if (typeof size === "string") {
      const [label, rawPrice] = size.split(":");
      return { label, price: rawPrice?.trim() ? rawPrice : basePrice, ingredients: undefined };
    }
    return size;
  });
  const addons = Array.isArray(body.addons) ? body.addons : [];
  const ingredients = Array.isArray(body.ingredients) ? body.ingredients : [];
  // Flavors are optional. Leaving `flavors` out of the request keeps the product's current flavors.
  const flavorLabels = body.flavors === undefined ? null : normalizeFlavorLabels(body.flavors);
  if (sizes.length > 20 || addons.length > 50 || ingredients.length > 100) throw httpError(400, "This menu item has too many sizes, add-ons, or ingredients.");
  const seenSizeLabels = new Set();
  sizes.forEach((size) => {
    const label = String(size?.label || "").trim();
    if (!label || label.length > 80 || seenSizeLabels.has(label.toLocaleLowerCase())) throw httpError(400, "Each serving size needs a unique label (up to 80 characters).");
    seenSizeLabels.add(label.toLocaleLowerCase());
    toMoney(size.price ?? basePrice, `Price for ${label}`);
  });

  const recipeInputs = normalizeRecipeEntries(ingredients, "Each default recipe ingredient");
  assertNoDuplicateRecipeNames(recipeInputs, "Default recipe");
  const sizeRecipeInputs = sizes.map((size) => {
    const entries = size.ingredients === undefined ? recipeInputs : normalizeRecipeEntries(size.ingredients, `The ${String(size.label).trim()} recipe`);
    assertNoDuplicateRecipeNames(entries, `The ${String(size.label).trim()} recipe`);
    return entries;
  });
  const hasEffectiveBaseRecipe = recipeInputs.length > 0 || sizeRecipeInputs.some((entries) => entries.length > 0);
  if (hasEffectiveBaseRecipe) {
    for (const [index, size] of sizes.entries()) {
      // A size may use its own ingredients (e.g. its own cup), but must not end up with none, or it would silently fall back to the base recipe.
      if (!sizeRecipeInputs[index]?.length) {
        throw httpError(400, `The ${String(size.label).trim()} size needs at least one ingredient.`);
      }
    }
  }
  const addonInputs = addons.map((addon) => {
    const rawInventoryItemId = addon?.inventoryItemId;
    const parsedInventoryItemId = rawInventoryItemId != null && rawInventoryItemId !== "" ? Number(rawInventoryItemId) : null;
    const inventoryItemId = Number.isSafeInteger(parsedInventoryItemId) && parsedInventoryItemId > 0 ? parsedInventoryItemId : null;
    const label = String(addon?.label || "").trim();
    const unit = String(addon?.unit || "pcs").trim();
    const stockUnit = String(addon?.stockUnit || unit).trim();
    const rawQuantity = String(addon?.quantityUsed ?? "").trim();
    const attachedAmount = rawQuantity.match(/^(\d+(?:\.\d+)?)\s*([a-z].*)$/i);
    if (attachedAmount) throw httpError(400, `For “${label || "this add-on"}”, enter only ${attachedAmount[1]} in Amount per serving and “${attachedAmount[2]}” in Recipe unit.`);
    const quantityUsed = Number(addon?.quantityUsed);
    const packedUnitError = explainPackedUnit(label || "this add-on", unit, "recipe")
      || explainPackedUnit(label || "this add-on", stockUnit, "stock");
    if (packedUnitError) throw httpError(400, packedUnitError);
    if (!label || label.length > 100 || !unit || unit.length > 40 || !stockUnit || stockUnit.length > 40
      || !Number.isFinite(quantityUsed) || quantityUsed <= 0 || quantityUsed > 100000
      || Number(quantityUsed.toFixed(6)) !== quantityUsed) {
      throw httpError(400, "Each add-on needs a name, price, stock unit, recipe unit, and positive usage amount up to 100,000 with at most 6 decimal places.");
    }
    return { inventoryItemId, label, unit, stockUnit, quantityUsed, price: toMoney(addon.price ?? 0, "Add-on price") };
  });
  if (new Set(addonInputs.map((entry) => entry.label.toLocaleLowerCase())).size !== addonInputs.length) {
    throw httpError(400, "Each add-on name can only appear once per menu item.");
  }

  // Resolve every ingredient and add-on non-lockingly in batch, then lock all inventory_items
  // in ascending id order to prevent AB-BA deadlocks across concurrent menu saves and orders.
  const allRecipeEntries = [...recipeInputs, ...sizeRecipeInputs.flat()];
  const candidateIds = [
    ...new Set(
      [...allRecipeEntries, ...addonInputs]
        .map((e) => Number(e.inventoryItemId))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
  const candidateNames = [
    ...new Set(
      [
        ...allRecipeEntries.map((e) => e.name.toLowerCase()),
        ...addonInputs.flatMap((e) => [e.label.toLowerCase(), e.label.replace(/^extra\s+/i, "").trim().toLowerCase()]),
      ].filter(Boolean),
    ),
  ];

  const itemIdMap = new Map();
  if (candidateIds.length > 0) {
    const idMarks = candidateIds.map(() => "?").join(",");
    const [idRows] = await connection.execute(
      `SELECT id, name FROM inventory_items WHERE id IN (${idMarks}) AND is_archived = FALSE`,
      candidateIds,
    );
    for (const row of idRows) itemIdMap.set(Number(row.id), row);
  }
  const itemNameMap = new Map();
  if (candidateNames.length > 0) {
    const nameMarks = candidateNames.map(() => "?").join(",");
    const [nameRows] = await connection.execute(
      `SELECT id, name FROM inventory_items WHERE LOWER(name) IN (${nameMarks}) AND is_archived = FALSE ORDER BY id ASC`,
      candidateNames,
    );
    for (const row of nameRows) {
      const k = String(row.name || "").toLowerCase();
      if (!itemNameMap.has(k)) itemNameMap.set(k, row);
    }
  }

  const ingredientLookupByKey = new Map();
  const requiredInventoryIds = new Set();

  for (const entry of allRecipeEntries) {
    const key = entry.name.toLocaleLowerCase();
    if (!ingredientLookupByKey.has(key)) {
      const item =
        (entry.inventoryItemId ? itemIdMap.get(Number(entry.inventoryItemId)) : null) ||
        itemNameMap.get(key) ||
        null;
      if (!item) {
        throw httpError(400, `Inventory item "${entry.name}" does not exist. Please add it to Inventory first.`);
      }
      const invId = Number(item.id);
      ingredientLookupByKey.set(key, invId);
      requiredInventoryIds.add(invId);
    }
  }

  const addonLookupByIndex = [];
  for (const entry of addonInputs) {
    const strippedName = entry.label.replace(/^extra\s+/i, "").trim().toLowerCase();
    const item =
      (entry.inventoryItemId ? itemIdMap.get(Number(entry.inventoryItemId)) : null) ||
      itemNameMap.get(entry.label.toLowerCase()) ||
      itemNameMap.get(strippedName) ||
      null;
    if (!item) {
      throw httpError(400, `Inventory item for add-on "${entry.label}" does not exist. Please add it to Inventory first.`);
    }
    const invId = Number(item.id);
    addonLookupByIndex.push(invId);
    requiredInventoryIds.add(invId);
  }

  const sortedInventoryIds = [...requiredInventoryIds].sort((a, b) => a - b);
  const lockedInventoryById = new Map();
  if (sortedInventoryIds.length > 0) {
    const marks = sortedInventoryIds.map(() => "?").join(",");
    const [lockedRows] = await connection.execute(
      `SELECT ii.id, ii.name, ii.unit, ii.category,
              COALESCE(ic.is_cup_category, FALSE) AS is_cup_category
         FROM inventory_items ii
         LEFT JOIN inventory_categories ic ON LOWER(ii.category) COLLATE utf8mb4_unicode_ci = LOWER(ic.name) COLLATE utf8mb4_unicode_ci
        WHERE ii.id IN (${marks}) AND ii.is_archived = FALSE
        ORDER BY ii.id ASC
          FOR UPDATE`,
      sortedInventoryIds,
    );
    for (const row of lockedRows) {
      lockedInventoryById.set(Number(row.id), row);
    }
  }

  const itemByName = new Map();
  for (const entry of [...recipeInputs, ...sizeRecipeInputs.flat()]) {
    const key = entry.name.toLocaleLowerCase();
    if (!itemByName.has(key)) {
      const invId = ingredientLookupByKey.get(key);
      const locked = lockedInventoryById.get(invId);
      if (!locked) {
        throw httpError(400, `Inventory item "${entry.name}" does not exist. Please add it to Inventory first.`);
      }
      const isCup = Boolean(locked.is_cup_category);
      itemByName.set(key, { inventoryItemId: Number(locked.id), stockUnit: locked.unit, itemName: locked.name, isCup });
    }
    if (!toInventoryQuantity(entry.quantityUsed, entry.unit, itemByName.get(key).stockUnit)) {
      throw httpError(400, `“${entry.unit}” for ${entry.name} cannot be converted to inventory unit “${itemByName.get(key).stockUnit}”. Choose units from the same group (weight, volume, or count).`);
    }
  }

  // Never copy sizeRecipeInputs[0] into base product_ingredients; keep base recipe explicit.
  const recipeItems = recipeInputs.map((entry) => ({ ...entry, ...itemByName.get(entry.name.toLocaleLowerCase()) }));
  const addonInventoryItems = addonInputs.map((entry, idx) => {
    const invId = addonLookupByIndex[idx];
    const locked = lockedInventoryById.get(invId);
    if (!locked) {
      throw httpError(400, `Inventory item for add-on "${entry.label}" does not exist. Please add it to Inventory first.`);
    }
    if (!toInventoryQuantity(entry.quantityUsed, entry.unit, locked.unit)) {
      throw httpError(400, `“${entry.unit}” for ${entry.label} cannot be converted to inventory unit “${locked.unit}”. Choose units from the same group (weight, volume, or count).`);
    }
    return { ...entry, inventoryItemId: Number(locked.id), stockUnit: locked.unit };
  });

  if (operationalFamily === "drink") {
    for (const [index, size] of sizes.entries()) {
      const label = String(size?.label || "").trim() || `Size ${index + 1}`;
      const sizeIngredients = sizeRecipeInputs[index] || [];
      const hasCup = sizeIngredients.some((entry) => {
        const base = itemByName.get(entry.name.toLocaleLowerCase());
        const qty = toInventoryQuantity(entry.quantityUsed, entry.unit, base?.stockUnit);
        return Boolean(base?.isCup) && qty && qty > 0;
      });
      if (!hasCup) {
        throw httpError(400, `Every drink size must have a cup selected from Inventory (serving size "${label}" is missing a cup).`);
      }
    }
  }

  await connection.execute("DELETE FROM product_sizes WHERE product_id = ?", [productId]);
  if (flavorLabels) {
    await connection.execute("DELETE FROM product_flavors WHERE product_id = ?", [productId]);
    if (flavorLabels.length > 0) {
      await connection.query(
        "INSERT INTO product_flavors (product_id, label, display_order) VALUES ?",
        [flavorLabels.map((label, index) => [productId, label, index])],
      );
    }
  }
  await connection.execute("DELETE FROM product_addons WHERE product_id = ?", [productId]);
  await connection.execute("DELETE FROM product_ingredients WHERE product_id = ?", [productId]);

  const sizeIngredientRows = [];
  for (const [index, size] of sizes.entries()) {
    const label = String(size?.label || "").trim();
    if (!label) continue;
    const [createdSize] = await connection.execute(
      "INSERT INTO product_sizes (product_id, label, price, display_order) VALUES (?, ?, ?, ?)",
      [productId, label.slice(0, 80), toMoney(size.price ?? basePrice, `Price for ${label}`), index],
    );
    const sizeIngredients = sizeRecipeInputs[index] || [];
    for (const entry of sizeIngredients) {
      const base = itemByName.get(entry.name.toLocaleLowerCase());
      const quantityUsed = toInventoryQuantity(entry.quantityUsed, entry.unit, base.stockUnit);
      if (!quantityUsed) throw httpError(400, `The ${label} quantity for ${entry.name} cannot be converted to its Inventory stock unit “${base.stockUnit}”.`);
      sizeIngredientRows.push([createdSize.insertId, base.inventoryItemId, entry.quantityUsed, entry.unit]);
    }
  }
  if (sizeIngredientRows.length > 0) {
    await connection.query(
      "INSERT INTO product_size_ingredients (product_size_id, inventory_item_id, quantity_used, unit) VALUES ?",
      [sizeIngredientRows],
    );
  }
  if (addonInventoryItems.length > 0) {
    const addonRows = addonInventoryItems.map((addon, index) => [
      productId,
      addon.label,
      addon.price,
      addon.inventoryItemId,
      addon.quantityUsed,
      addon.unit,
      index,
    ]);
    await connection.query(
      "INSERT INTO product_addons (product_id, label, price, inventory_item_id, quantity_used, usage_unit, display_order) VALUES ?",
      [addonRows],
    );
  }
  if (recipeItems.length > 0) {
    const recipeRows = recipeItems.map((entry) => [
      productId,
      entry.inventoryItemId,
      entry.quantityUsed,
      entry.unit,
    ]);
    await connection.query(
      "INSERT INTO product_ingredients (product_id, inventory_item_id, quantity_used, unit) VALUES ?",
      [recipeRows],
    );
  }
  return productId;
}

const VALID_OPERATIONAL_FAMILIES = ["drink", "fries", "snack_pieces", "single_fixed", "general"];

router.get("/categories", optionalAuth, async (request, response) => {
  response.set("Vary", "Authorization");
  if (request.authUser) {
    response.set("Cache-Control", "private, no-store");
  }
  const showAll = Boolean(request.authUser && ["admin", "staff"].includes(request.authUser.role))
    && request.query.all === "true";

  const [rows] = await pool.execute(
    `SELECT c.id, c.name, c.description, c.operational_family AS operationalFamily,
            c.display_order AS displayOrder, c.is_active AS isActive,
            COUNT(CASE WHEN p.is_archived = FALSE THEN 1 END) AS productCount,
            COUNT(CASE WHEN p.is_archived = TRUE THEN 1 END) AS archivedProductCount
       FROM menu_categories c
       LEFT JOIN menu_products p ON p.category_id = c.id
      WHERE (? = 1 OR c.is_active = TRUE)
      GROUP BY c.id
      ORDER BY c.display_order ASC, c.name ASC`,
    [showAll ? 1 : 0],
  );
  response.json(rows.map((row) => {
    const productCount = Number(row.productCount || 0);
    const archivedProductCount = Number(row.archivedProductCount || 0);
    return {
      id: Number(row.id),
      name: row.name,
      description: row.description || "",
      operationalFamily: row.operationalFamily || "general",
      displayOrder: Number(row.displayOrder || 0),
      isActive: Boolean(row.isActive),
      productCount,
      archivedProductCount,
      totalCount: productCount + archivedProductCount,
    };
  }));
});

router.post("/categories", requireAuth, requireRole("admin"), async (request, response) => {
  const name = String(request.body?.name || "").trim().slice(0, 100);
  if (!name) throw httpError(400, "Category name is required.");

  const description = String(request.body?.description || "").trim().slice(0, 500) || null;
  const rawFamily = String(request.body?.operationalFamily || "general").trim().toLowerCase();
  const operationalFamily = VALID_OPERATIONAL_FAMILIES.includes(rawFamily) ? rawFamily : "general";
  const displayOrder = Number.isInteger(Number(request.body?.displayOrder)) && Number(request.body?.displayOrder) >= 0
    ? Number(request.body.displayOrder)
    : 0;
  const isActive = request.body?.isActive === false ? 0 : 1;

  try {
    const [result] = await pool.execute(
      `INSERT INTO menu_categories (name, description, operational_family, display_order, is_active)
       VALUES (?, ?, ?, ?, ?)`,
      [name, description, operationalFamily, displayOrder, isActive],
    );

    response.status(201).json({
      id: Number(result.insertId),
      name,
      description: description || "",
      operationalFamily,
      displayOrder,
      isActive: Boolean(isActive),
      productCount: 0,
    });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      throw httpError(409, `A menu category named “${name}” already exists.`);
    }
    throw error;
  }
});

router.put("/categories/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const id = idFrom(request.params.id);
  const name = String(request.body?.name || "").trim().slice(0, 100);
  if (!name) throw httpError(400, "Category name cannot be empty.");

  const [[existing]] = await pool.execute("SELECT id, name FROM menu_categories WHERE id = ?", [id]);
  if (!existing) throw httpError(404, "Menu category not found.");

  const description = request.body?.description !== undefined
    ? (String(request.body.description || "").trim().slice(0, 500) || null)
    : null;
  const rawFamily = String(request.body?.operationalFamily || "general").trim().toLowerCase();
  const operationalFamily = VALID_OPERATIONAL_FAMILIES.includes(rawFamily) ? rawFamily : "general";
  const displayOrder = Number.isInteger(Number(request.body?.displayOrder)) && Number(request.body?.displayOrder) >= 0
    ? Number(request.body.displayOrder)
    : 0;
  const isActive = request.body?.isActive === false ? 0 : 1;

  try {
    await pool.execute(
      `UPDATE menu_categories
          SET name = ?, description = ?, operational_family = ?, display_order = ?, is_active = ?
        WHERE id = ?`,
      [name, description, operationalFamily, displayOrder, isActive, id],
    );

    const [[countRow]] = await pool.execute(
      "SELECT COUNT(*) AS total FROM menu_products WHERE category_id = ? AND is_archived = FALSE",
      [id],
    );

    response.json({
      id,
      name,
      description: description || "",
      operationalFamily,
      displayOrder,
      isActive: Boolean(isActive),
      productCount: Number(countRow?.total || 0),
    });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      throw httpError(409, `A menu category named “${name}” already exists.`);
    }
    throw error;
  }
});

router.delete("/categories/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const id = idFrom(request.params.id);
  const [[category]] = await pool.execute("SELECT id, name FROM menu_categories WHERE id = ?", [id]);
  if (!category) throw httpError(404, "Menu category not found.");

  // Charlotte's Zero-Trust Referential Integrity Guard (checks active and archived products)
  const [[usage]] = await pool.execute(
    "SELECT COUNT(*) AS total FROM menu_products WHERE category_id = ?",
    [id],
  );
  if (usage.total > 0) {
    throw httpError(409, `Cannot delete category “${category.name}”: ${usage.total} product(s) (including archived items) are assigned to it. Reassign or remove them first.`);
  }

  await pool.execute("DELETE FROM menu_categories WHERE id = ?", [id]);
  response.json({ message: `Menu category “${category.name}” deleted successfully.`, id });
});

router.put("/categories/:id/reassign-and-delete", requireAuth, requireRole("admin"), async (request, response) => {
  const id = idFrom(request.params.id);
  const targetId = Number(request.body?.targetCategoryId);
  if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === id) {
    throw httpError(400, "Valid target category ID is required for reassignment.");
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const sortedCategoryIds = [id, targetId].sort((a, b) => a - b);
    const [lockedCategories] = await connection.execute(
      "SELECT id, name FROM menu_categories WHERE id IN (?, ?) ORDER BY id ASC FOR UPDATE",
      sortedCategoryIds,
    );
    const sourceCategory = lockedCategories.find((c) => Number(c.id) === id);
    if (!sourceCategory) throw httpError(404, "Source menu category not found.");

    const targetCategory = lockedCategories.find((c) => Number(c.id) === targetId);
    if (!targetCategory) throw httpError(404, "Target menu category not found.");

    const [updateResult] = await connection.execute(
      "UPDATE menu_products SET category_id = ? WHERE category_id = ?",
      [targetId, id],
    );

    await connection.execute("DELETE FROM menu_categories WHERE id = ?", [id]);
    await connection.commit();
    response.json({
      message: `Menu category “${sourceCategory.name}” deleted. Reassigned ${updateResult.affectedRows} item(s) to “${targetCategory.name}”.`,
      id,
      reassignedCount: updateResult.affectedRows,
    });
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
});

router.get("/", optionalAuth, async (request, response) => {
  response.set("Vary", "Authorization");
  if (request.authUser) {
    response.set("Cache-Control", "private, no-store");
  }
  const includeUnavailable = Boolean(request.authUser && ["admin", "staff"].includes(request.authUser.role))
    && request.query.all === "true";
  const includeInventory = Boolean(request.authUser && ["admin", "staff"].includes(request.authUser.role));
  const includeCost = Boolean(request.authUser && request.authUser.role === "admin");
  const mediaMode = request.query?.media === "url" ? "url" : null;
  response.json(await listProducts(includeUnavailable, includeInventory, pool, includeCost, { mediaMode }));
});

router.post("/", requireAuth, requireRole("admin"), async (request, response) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const id = await saveProduct(connection, request.body);
    await connection.commit();
    const [created] = await listProducts(true, true, pool, true, { productId: Number(id) });
    response.status(201).json(created);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
});

router.put("/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const id = idFrom(request.params.id);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await saveProduct(connection, request.body, id);
    await connection.commit();
    const [updated] = await listProducts(true, true, pool, true, { productId: id });
    response.json(updated);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
});

router.delete("/:id", requireAuth, requireRole("admin"), async (request, response) => {
  const id = idFrom(request.params.id);
  const [[existing]] = await pool.execute(
    `SELECT p.id, p.name, p.base_price, c.name AS category
       FROM menu_products p LEFT JOIN menu_categories c ON c.id = p.category_id
      WHERE p.id = ? AND p.is_archived = FALSE`,
    [id],
  );
  if (!existing) throw httpError(404, "Menu item not found.");
  await pool.execute(
    "UPDATE menu_products SET is_archived = TRUE, archived_at = NOW(), archived_by = ? WHERE id = ?",
    [request.authUser?.sub || null, id],
  );
  await recordArchiveAudit(pool, {
    entityType: "menu_product",
    entityId: id,
    entityName: existing.name,
    action: "archived",
    actorId: request.authUser?.sub || null,
    actorName: request.authUser?.displayName || request.authUser?.username || "Admin",
    note: "Moved to 30-day Archive from Menu Management",
  });
  response.status(204).end();
});

export default router;
