import { Router } from "express";
import { createHash, randomBytes } from "node:crypto";
import pool from "../database.js";
import { httpError, requireAuth, requireRole } from "../middleware/auth.js";
import { toInventoryQuantity } from "../utils/inventoryUnits.js";
import { getManilaDateString, postOrderSaleAndCogs } from "../utils/ledgerService.js";
import { parseOptionalClientRequestId, parsePositiveIntId } from "../utils/validation.js";
import { decryptField, encryptField } from "../utils/fieldCrypto.js";
import { loadBusinessSettings } from "./settings.js";
import { listProducts } from "./menu.js";
import {
  findUnusedOrderNumber,
  groupRowsByKey,
  loadOrderByNumber,
  loadOrders,
  loadOrderSummary,
  normalizeBaseSizeLabel,
  ORDER_FLOW as orderFlow,
  ORDER_TYPES as orderTypes,
  PAYMENT_METHODS as paymentMethods,
  selectRecipe,
  VALID_ORDER_STATUSES,
} from "../services/ordersQueryService.js";
import {
  executeOrderItemRevert,
  executeVoidOrder,
} from "../services/ordersReversalService.js";
import {
  assertNotAwaitingGateway,
  paymentTablesReady,
  recordOrderPayment,
  toCentavos,
} from "../services/paymentSettlementService.js";
import { isGcashGatewayEnabled } from "../services/paymongoClient.js";

export { selectRecipe };

const router = Router();

export function parseCustomerRequestItems(rawItems, products) {
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 20) {
    throw httpError(400, "Choose between 1 and 20 menu items.");
  }
  const productsById = new Map(products.map((product) => [Number(product.id), product]));
  let subtotal = 0;
  let totalQuantity = 0;
  const items = rawItems.map((raw) => {
    const productId = Number(raw?.productId);
    const quantity = Number(raw?.quantity);
    if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 100) {
      throw httpError(400, "Each item needs a valid menu product and quantity.");
    }
    totalQuantity += quantity;
    if (totalQuantity > 100) throw httpError(400, "A pickup request can contain at most 100 items.");

    const product = productsById.get(productId);
    if (!product || product.available !== true || Number(product.stock) <= 0) {
      throw httpError(409, "One of the selected menu items is no longer available.");
    }
    const sizeLabel = String(raw?.size || "").trim().slice(0, 80);
    const sizeOptions = product.sizes || [];
    const size = sizeOptions.length
      ? sizeOptions.find((entry) => String(entry.label || "").trim().toLowerCase() === sizeLabel.toLowerCase())
      : sizeLabel.toLowerCase() === "regular"
        ? { label: "Regular", price: Number(String(product.price).replace(/[^\d.-]/g, "")), stock: Number(product.stock) }
        : null;
    if (!size) throw httpError(409, `The selected size for ${product.name} is no longer available.`);
    if (Number.isFinite(Number(size.stock)) && quantity > Number(size.stock)) {
      throw httpError(409, `There are not enough ${product.name} servings available for this request.`);
    }

    const requestedAddons = Array.isArray(raw?.addons)
      ? [...new Set(raw.addons.map((addon) => String(addon).trim()).filter(Boolean))]
      : [];
    const addons = requestedAddons.map((label) => {
      const addon = (product.addons || []).find((entry) => String(entry.label || "").trim().toLowerCase() === label.toLowerCase());
      if (!addon) throw httpError(409, `An add-on for ${product.name} is no longer available.`);
      return { label: addon.label, price: Number(addon.price || 0) };
    });
    const unitPrice = Number((Number(size.price) + addons.reduce((sum, addon) => sum + addon.price, 0)).toFixed(2));
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw httpError(409, `The current price for ${product.name} is unavailable.`);
    if (raw?.expectedUnitPrice !== undefined && raw.expectedUnitPrice !== null && raw.expectedUnitPrice !== "") {
      const expected = Number(raw.expectedUnitPrice);
      if (!Number.isFinite(expected) || Math.abs(expected - unitPrice) > 0.01) {
        throw httpError(409, `The price for ${product.name} (${size.label}) changed. Review your cart and try again.`);
      }
    }
    const lineTotal = Number((unitPrice * quantity).toFixed(2));
    subtotal = Number((subtotal + lineTotal).toFixed(2));
    return {
      productId,
      name: product.name,
      category: product.category,
      image: product.image || "",
      size: size.label,
      quantity,
      addons,
      unitPrice,
      lineTotal,
    };
  });
  if (subtotal > 1_000_000) throw httpError(400, "The pickup request total is too large.");
  return { items, subtotal };
}

export function fingerprintCustomerRequest({ customerName, customerPhone, orderType, notes, items }) {
  const normalized = {
    customerName,
    customerPhone,
    orderType,
    notes,
    items: items.map((item) => ({
      productId: Number(item.productId),
      size: String(item.size || "").trim(),
      quantity: Number(item.quantity),
      addons: Array.isArray(item.addons) ? item.addons.map((addon) => String(addon).trim()).sort() : [],
      expectedUnitPrice: item.expectedUnitPrice == null || item.expectedUnitPrice === "" ? null : Number(item.expectedUnitPrice),
    })),
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function customerRequestResponse(row) {
  return {
    id: Number(row.id),
    requestNumber: row.request_number,
    status: row.status,
    subtotal: Number(row.subtotal),
  };
}

function parseSavedRequestItems(raw) {
  if (Array.isArray(raw)) return raw;
  try { return JSON.parse(String(raw || "[]")); } catch { return []; }
}

function stripControlCharacters(value, allowLineBreaks = false) {
  return [...String(value)].filter((character) => {
    const code = character.codePointAt(0);
    if (code >= 0x20 && code !== 0x7f) return true;
    return allowLineBreaks && [0x09, 0x0a, 0x0d].includes(code);
  }).join("");
}

// Public storefront requests are unpaid and do not alter stock or the ledger. Staff review them
// first; a sale is only created later through the normal POS checkout.
router.post("/customer-requests", async (request, response) => {
  const rawName = typeof request.body?.customerName === "string" ? request.body.customerName : "";
  const customerName = stripControlCharacters(rawName).trim().slice(0, 120);
  if (customerName.length < 2) throw httpError(400, "Enter your name so staff can confirm your request.");
  const customerPhone = String(request.body?.customerPhone || "").trim();
  const compactPhone = customerPhone.replace(/[\s().-]/g, "");
  if (compactPhone.length < 7 || compactPhone.length > 16 || !/^\+?\d+$/.test(compactPhone)) {
    throw httpError(400, "Enter a valid phone number for pickup confirmation.");
  }
  const orderType = request.body?.orderType === "Takeout" ? "Takeout" : "Counter";
  const notes = stripControlCharacters(request.body?.notes || "", true).trim().slice(0, 500) || null;
  const clientRequestId = parseOptionalClientRequestId(request.body?.clientRequestId, { fieldName: "clientRequestId" });
  if (!clientRequestId) throw httpError(400, "Request could not be safely submitted. Refresh the page and try again.");

  const rawItems = Array.isArray(request.body?.items) ? request.body.items : [];
  const requestFingerprint = fingerprintCustomerRequest({ customerName, customerPhone: compactPhone, orderType, notes, items: rawItems });
  const [[existing]] = await pool.execute(
    "SELECT id, request_number, request_fingerprint, status, subtotal FROM customer_order_requests WHERE client_request_id = ? LIMIT 1",
    [clientRequestId],
  );
  if (existing) {
    if (existing.request_fingerprint !== requestFingerprint) throw httpError(409, "This request ID was already used for different items.");
    return response.status(200).json(customerRequestResponse(existing));
  }

  const menuProducts = await listProducts(false, false, pool, false, { mediaMode: "url" });
  const { items, subtotal } = parseCustomerRequestItems(rawItems, menuProducts);
  const requestNumber = `WEB-${getManilaDateString().replaceAll("-", "")}-${randomBytes(3).toString("hex").toUpperCase()}`;
  try {
    const [created] = await pool.execute(
      `INSERT INTO customer_order_requests
         (request_number, client_request_id, request_fingerprint, customer_name, customer_phone_encrypted,
          order_type, items_json, subtotal, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [requestNumber, clientRequestId, requestFingerprint, customerName, encryptField(compactPhone), orderType, JSON.stringify(items), subtotal, notes],
    );
    return response.status(201).json({ id: Number(created.insertId), requestNumber, status: "pending", subtotal });
  } catch (error) {
    if (error.code !== "ER_DUP_ENTRY") throw error;
    const [[replayed]] = await pool.execute(
      "SELECT id, request_number, request_fingerprint, status, subtotal FROM customer_order_requests WHERE client_request_id = ? LIMIT 1",
      [clientRequestId],
    );
    if (!replayed) throw error;
    if (replayed.request_fingerprint !== requestFingerprint) throw httpError(409, "This request ID was already used for different items.");
    return response.status(200).json(customerRequestResponse(replayed));
  }
});

router.get("/customer-requests", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const status = String(request.query?.status || "pending");
  if (!['pending', 'confirmed', 'declined', 'all'].includes(status)) throw httpError(400, "Invalid customer request status.");
  const limit = Math.min(200, Math.max(1, Number.parseInt(request.query?.limit, 10) || 100));
  const where = status === "all" ? "" : "WHERE status = ?";
  const params = status === "all" ? [] : [status];
  const [rows] = await pool.execute(
    `SELECT id, request_number, customer_name, customer_phone_encrypted, order_type, items_json, subtotal,
            notes, status, created_at, reviewed_at, review_note
       FROM customer_order_requests ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
    params,
  );
  response.set("Cache-Control", "private, no-store");
  response.set("Vary", "Authorization");
  response.json({ items: rows.map((row) => ({
    id: Number(row.id),
    requestNumber: row.request_number,
    customerName: row.customer_name,
    customerPhone: decryptField(row.customer_phone_encrypted) || "",
    orderType: row.order_type,
    items: parseSavedRequestItems(row.items_json),
    subtotal: Number(row.subtotal),
    notes: row.notes,
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    reviewNote: row.review_note,
  })) });
});

router.patch("/customer-requests/:id/status", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const id = parsePositiveIntId(request.params.id, "request ID");
  const status = String(request.body?.status || "");
  if (!['confirmed', 'declined'].includes(status)) throw httpError(400, "Choose confirmed or declined.");
  const reviewNote = String(request.body?.reviewNote || "").trim().slice(0, 255) || null;
  const [updated] = await pool.execute(
    `UPDATE customer_order_requests
        SET status = ?, review_note = ?, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ?
      WHERE id = ? AND status = 'pending'`,
    [status, reviewNote, request.authUser.sub, id],
  );
  if (updated.affectedRows === 0) {
    const [[existing]] = await pool.execute("SELECT id, request_number, status FROM customer_order_requests WHERE id = ? LIMIT 1", [id]);
    if (!existing) throw httpError(404, "Pickup request not found.");
    if (existing.status !== status) throw httpError(409, "This pickup request has already been reviewed.");
    return response.json({ id: Number(existing.id), requestNumber: existing.request_number, status: existing.status });
  }
  const [[saved]] = await pool.execute("SELECT id, request_number, status FROM customer_order_requests WHERE id = ? LIMIT 1", [id]);
  response.json({ id: Number(saved.id), requestNumber: saved.request_number, status: saved.status });
});

// Subtract an amount from one numeric column on many rows in a single UPDATE, refusing any row that
// would go below zero. pairs = [[id, amount], ...]. If a row is refused this throws, and the caller's
// transaction rolls back, so an order never half-applies. table and column are code constants.
async function decrementGuarded(connection, table, column, pairs, message) {
  if (!pairs.length) return;
  const amountById = pairs.map(() => "WHEN ? THEN ?").join(" ");
  const amountParams = pairs.flat();
  const [result] = await connection.execute(
    `UPDATE ${table}
        SET ${column} = ${column} - CASE id ${amountById} END
      WHERE id IN (${pairs.map(() => "?").join(",")})
        AND ${column} >= CASE id ${amountById} END`,
    [...amountParams, ...pairs.map(([id]) => id), ...amountParams],
  );
  if (result.affectedRows !== pairs.length) throw httpError(409, message);
}

router.get("/summary", requireAuth, requireRole("admin"), async (_request, response) => {
  response.json(await loadOrderSummary());
});

router.get("/", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const limit = Math.min(Math.max(1, Number(request.query?.limit || 500)), 5000);
  const includeCost = request.authUser.role === "admin";
  let statuses = null;
  if (request.query?.status !== undefined && String(request.query.status).trim() !== "") {
    statuses = [...new Set(
      String(request.query.status)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    )];
    for (const s of statuses) {
      if (!VALID_ORDER_STATUSES.has(s)) {
        throw httpError(400, `Invalid status filter '${s}'. Allowed: Pending, Preparing, Completed, Cancelled.`);
      }
    }
  }
  response.json(await loadOrders(limit, { includeCost, statuses }));
});

router.get("/active-queue", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const includeCost = request.authUser.role === "admin";
  // Orders still waiting on their GCash QR stay off the kitchen queue until PayMongo confirms them.
  response.json(await loadOrders(null, {
    includeCost,
    statuses: ["Pending", "Preparing"],
    excludeAwaitingGateway: await paymentTablesReady(),
  }));
});

router.get("/:orderNumber", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const includeCost = request.authUser.role === "admin";
  const order = await loadOrderByNumber(request.params.orderNumber, {
    includeCost,
    includeDetails: true,
  });
  if (!order) throw httpError(404, "Order not found.");
  response.json(order);
});

router.post("/", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  // With the GCash gateway on, staff can't mark a GCash order paid by hand: it goes through
  // POST /api/payments/gcash, which waits for PayMongo. Admins keep the manual path.
  if (
    request.body?.paymentMethod === "GCash" &&
    request.authUser.role !== "admin" &&
    isGcashGatewayEnabled()
  ) {
    throw httpError(409, "GCash orders must be paid through the GCash QR. Use \"Show GCash QR\" at checkout.");
  }
  const result = await placeOrder(request);
  response.status(result.status).json(result.order);
});

/**
 * Validate, price, stock-check and save an order in one transaction.
 * awaitingGateway: save it Unpaid (stock still held, no sale posted yet) together with a
 * 'creating' payment_transactions row, so it stays out of the kitchen queue until PayMongo
 * confirms the payment. Returns { status, order, gatewayTransactionId }.
 */
export async function placeOrder(request, { awaitingGateway = false } = {}) {
  const items = Array.isArray(request.body?.items) ? request.body.items : [];
  if (!items.length || items.length > 100) throw httpError(400, "An order must contain between 1 and 100 items.");
  const rawType = request.body?.type;
  if (rawType !== undefined && rawType !== null && String(rawType).trim() !== "" && !orderTypes.includes(rawType)) {
    throw httpError(400, `Invalid order type. Allowed: ${orderTypes.join(", ")}.`);
  }
  const type = rawType ? String(rawType) : "Takeout";
  const rawPaymentMethod = request.body?.paymentMethod;
  if (
    rawPaymentMethod !== undefined &&
    rawPaymentMethod !== null &&
    String(rawPaymentMethod).trim() !== "" &&
    !paymentMethods.includes(rawPaymentMethod)
  ) {
    throw httpError(400, `Invalid payment method. Allowed: ${paymentMethods.join(", ")}.`);
  }
  const paymentMethod = awaitingGateway ? "GCash" : rawPaymentMethod ? String(rawPaymentMethod) : "Cash";
  const cleanClientRequestId = parseOptionalClientRequestId(request.body?.clientRequestId);
  const customer = String(request.body.customerName || "Walk-in Customer").trim().slice(0, 160) || "Walk-in Customer";
  const orderNotes = String(request.body?.notes || "").trim().slice(0, 500) || null;
  const stationName = String(request.body?.stationName || "").trim().slice(0, 80) || null;
  const validatedItems = items.map((item) => {
    const productId = Number(item.productId);
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1000) {
      throw httpError(400, "Each order item needs a valid menu item and quantity.");
    }
    return { item, productId, quantity };
  });

  if (cleanClientRequestId) {
    const [[existingOrder]] = await pool.execute(
      "SELECT id, order_number FROM orders WHERE created_by = ? AND client_request_id = ? LIMIT 1",
      [request.authUser.sub, cleanClientRequestId],
    );
    if (existingOrder) {
      const loaded = await loadOrderByNumber(existingOrder.order_number, {
        includeCost: request.authUser.role === "admin",
      });
      if (
        !awaitingGateway &&
        loaded &&
        loaded.type === type &&
        loaded.paymentMethod === paymentMethod &&
        (loaded.items?.length || 0) === validatedItems.length
      ) {
        return { status: 200, order: loaded, gatewayTransactionId: null };
      }
      throw httpError(409, "Client request ID was already used for a different order.");
    }
  }

  const bizSettings = await loadBusinessSettings();
  const connection = await pool.getConnection();
  let orderNumber;
  let gatewayTransactionId = null;
  let txOpen = false;
  try {
    await connection.beginTransaction();
    txOpen = true;
    orderNumber = await findUnusedOrderNumber(connection);
    // open_user_id is user_id while a shift is open and NULL once it closes, with a UNIQUE key
    // (migration 040): one point lookup that locks one index record, not the cashier's whole history.
    const [[activeSession]] = await connection.execute(
      "SELECT id FROM cashier_sessions WHERE open_user_id = ? LIMIT 1 FOR UPDATE",
      [request.authUser.sub],
    );
    const sessionId = activeSession ? Number(activeSession.id) : null;
    if (bizSettings.enforceShiftGate && !activeSession) {
      throw httpError(409, "Open a cashier shift before placing orders (Shift Gate is active in Settings).");
    }

    const sortedProductIds = [...new Set(validatedItems.map((entry) => entry.productId))].sort((a, b) => a - b);
    const lockProductMarks = sortedProductIds.map(() => "?").join(",");
    const [lockedProducts] = await connection.execute(
      `SELECT p.id, p.name, p.base_price, p.cost_price, p.stock_quantity, p.is_available, c.name AS category
         FROM menu_products p LEFT JOIN menu_categories c ON c.id = p.category_id
        WHERE p.id IN (${lockProductMarks}) AND p.is_archived = FALSE
        ORDER BY p.id ASC
          FOR UPDATE`,
      sortedProductIds,
    );
    const productsById = new Map(lockedProducts.map((row) => [Number(row.id), row]));

    const lineItems = [];
    let subtotal = 0;

    // Sizes for every product in one round trip (was one query per line). Matching stays in JS below.
    const [sizeRows] = await connection.execute(
      `SELECT id, product_id, label, price FROM product_sizes
        WHERE product_id IN (${lockProductMarks})
        ORDER BY display_order ASC, id ASC`,
      sortedProductIds,
    );
    const sizesByProduct = groupRowsByKey(sizeRows, "product_id");

    // Flavors for every product in one round trip. A product that lists flavors needs exactly one on
    // each line; a product without flavors takes none. Flavors share the size's price and recipe.
    const [flavorRows] = await connection.execute(
      `SELECT product_id, label FROM product_flavors
        WHERE product_id IN (${lockProductMarks})
        ORDER BY display_order ASC, id ASC`,
      sortedProductIds,
    );
    const flavorsByProduct = groupRowsByKey(flavorRows, "product_id");

    // Every requested add-on in one round trip (was one query per add-on). Each UNION ALL branch is
    // the old single-add-on query, so `pa.label = ?` still compares with the column's collation
    // (case- and accent-insensitive): "pearl" keeps matching "Pearl".
    const addonRequests = [];
    const addonKeysByLine = validatedItems.map(({ item, productId }) => {
      const names = Array.isArray(item.addons) ? [...new Set(item.addons.map((addon) => String(addon).trim()).filter(Boolean))] : [];
      return names.map((name) => addonRequests.push([productId, name]) - 1);
    });
    const addonsByKey = new Map();
    if (addonRequests.length) {
      const [addonRows] = await connection.execute(
        addonRequests.map((_, key) => `SELECT ${key} AS request_key, pa.label, pa.price, pa.inventory_item_id, pa.quantity_used, pa.usage_unit,
                i.name AS inventory_name, i.unit AS inventory_unit
           FROM product_addons pa LEFT JOIN inventory_items i ON i.id = pa.inventory_item_id
          WHERE pa.product_id = ? AND pa.label = ?`).join(" UNION ALL "),
        addonRequests.flat(),
      );
      for (const row of addonRows) addonsByKey.set(Number(row.request_key), row);
    }

    for (const [lineIndex, { item, productId, quantity }] of validatedItems.entries()) {
      const product = productsById.get(productId);
      if (!product || !product.is_available) throw httpError(409, "A selected menu item is unavailable.");

      const requestedSizeLabel = String(item.size || "Regular").trim().slice(0, 80);
      const productSizes = sizesByProduct.get(productId) || [];
      let size = productSizes.find(
        (s) => String(s.label || "").trim().toLowerCase() === requestedSizeLabel.toLowerCase(),
      );
      if (!size) {
        const targetBase = normalizeBaseSizeLabel(requestedSizeLabel);
        const baseMatches = productSizes.filter((s) => normalizeBaseSizeLabel(s.label) === targetBase);
        if (baseMatches.length === 1) {
          size = baseMatches[0];
        }
      }
      if (!size) throw httpError(400, `The selected size for ${product.name} is no longer available.`);
      const canonicalSizeLabel = String(size.label).trim().slice(0, 80);
      const productFlavors = flavorsByProduct.get(productId) || [];
      const requestedFlavor = String(item.flavor ?? "").trim();
      let flavorLabel = null;
      if (productFlavors.length) {
        if (!requestedFlavor) throw httpError(400, `Choose a flavor for ${product.name}.`);
        const matchedFlavor = productFlavors.find((f) => String(f.label).trim().toLowerCase() === requestedFlavor.toLowerCase());
        if (!matchedFlavor) throw httpError(400, `The flavor “${requestedFlavor.slice(0, 80)}” for ${product.name} is no longer available.`);
        flavorLabel = String(matchedFlavor.label).trim().slice(0, 80);
      } else if (requestedFlavor) {
        throw httpError(400, `${product.name} does not have flavors.`);
      }
      const addonPrices = [];
      for (const key of addonKeysByLine[lineIndex]) {
        const addon = addonsByKey.get(key);
        if (!addon) throw httpError(400, `An add-on for ${product.name} is no longer available.`);
        const stockQuantityPerServing = toInventoryQuantity(addon.quantity_used, addon.usage_unit || addon.inventory_unit, addon.inventory_unit);
        if (!addon.inventory_item_id || !stockQuantityPerServing || !addon.inventory_unit) {
          throw httpError(409, `${addon.label} needs Inventory setup. Ask an admin to edit and save ${product.name} in Menu Management first.`);
        }
        addonPrices.push({
          label: addon.label,
          price: Number(addon.price),
          inventoryItemId: Number(addon.inventory_item_id),
          inventoryName: addon.inventory_name,
          unit: addon.inventory_unit,
          quantityPerServing: stockQuantityPerServing,
        });
      }
      const unitPrice = Number((Number(size.price) + addonPrices.reduce((sum, addon) => sum + addon.price, 0)).toFixed(2));
      const clientUnitPrice = item.expectedUnitPrice ?? item.price;
      if (clientUnitPrice !== undefined && clientUnitPrice !== null && clientUnitPrice !== "") {
        const expectedPrice = Number(clientUnitPrice);
        if (!Number.isFinite(expectedPrice) || Math.abs(unitPrice - expectedPrice) > 0.01) {
          throw httpError(400, `The price for ${product.name} (${canonicalSizeLabel}) does not match the current menu price.`);
        }
      }
      subtotal = Math.round((subtotal + unitPrice * quantity) * 100) / 100;
      const itemInstructions = String(item.instructions || item.notes || "").trim().slice(0, 500) || null;
      lineItems.push({
        product,
        quantity,
        sizeId: Number(size.id),
        sizeLabel: canonicalSizeLabel,
        flavorLabel,
        unitPrice,
        addonPrices,
        sugarLevel: String(item.sugarLevel || "").slice(0, 40) || null,
        instructions: itemInstructions,
      });
    }

    const productIds = [...new Set(lineItems.map((line) => Number(line.product.id)))];
    const productMarks = productIds.map(() => "?").join(",");
    const [recipeRows] = await connection.execute(
      `SELECT pi.product_id, pi.inventory_item_id, pi.quantity_used, pi.unit AS recipe_unit,
              i.name AS inventory_name, i.unit AS inventory_unit, i.quantity AS inventory_quantity
         FROM product_ingredients pi
         JOIN inventory_items i ON i.id = pi.inventory_item_id
        WHERE pi.product_id IN (${productMarks})
        ORDER BY pi.inventory_item_id, pi.product_id`,
      productIds,
    );
    const selectedSizeIds = [...new Set(lineItems.map((line) => line.sizeId))];
    const sizeMarks = selectedSizeIds.map(() => "?").join(",");
    const [sizeRecipeRows] = await connection.execute(
      `SELECT psi.product_size_id, psi.inventory_item_id, psi.quantity_used, psi.unit AS recipe_unit,
              i.name AS inventory_name, i.unit AS inventory_unit
         FROM product_size_ingredients psi
         JOIN inventory_items i ON i.id = psi.inventory_item_id
        WHERE psi.product_size_id IN (${sizeMarks})
        ORDER BY psi.inventory_item_id, psi.product_size_id`,
      selectedSizeIds,
    );
    const recipesByProduct = new Map();
    const recipesBySize = new Map();
    const inventoryNeeds = new Map();
    recipeRows.forEach((ingredient) => {
      const productId = Number(ingredient.product_id);
      const inventoryItemId = Number(ingredient.inventory_item_id);
      const quantityPerServing = Number(ingredient.quantity_used);
      const recipeUnit = String(ingredient.recipe_unit || "").trim();
      const inventoryUnit = String(ingredient.inventory_unit || "").trim();
      const stockQuantityPerServing = toInventoryQuantity(quantityPerServing, recipeUnit, inventoryUnit);
      if (!stockQuantityPerServing) {
        throw httpError(409, `The recipe for ${lineItems.find((line) => Number(line.product.id) === productId)?.product.name || "a menu item"} is incomplete or its units cannot be converted to Inventory. Update its recipe before ordering.`);
      }
      const entries = recipesByProduct.get(productId) || [];
      entries.push({
        inventoryItemId,
        inventoryName: ingredient.inventory_name,
        unit: inventoryUnit,
        quantityPerServing: stockQuantityPerServing,
      });
      recipesByProduct.set(productId, entries);
      inventoryNeeds.set(inventoryItemId, {
        inventoryName: ingredient.inventory_name,
        unit: inventoryUnit,
        required: 0,
      });
    });
    sizeRecipeRows.forEach((ingredient) => {
      const sizeId = Number(ingredient.product_size_id);
      const entries = recipesBySize.get(sizeId) || [];
      entries.push({
        inventoryItemId: Number(ingredient.inventory_item_id),
        inventoryName: ingredient.inventory_name,
        unit: ingredient.inventory_unit,
        quantityPerServing: toInventoryQuantity(ingredient.quantity_used, ingredient.recipe_unit, ingredient.inventory_unit),
      });
      recipesBySize.set(sizeId, entries);
    });

    for (const line of lineItems) {
      const perItem = new Map();
      const addUsage = (usage, source) => {
        const inventoryItemId = Number(usage.inventoryItemId);
        const key = `${source}:${inventoryItemId}`;
        const current = perItem.get(key) || {
          source,
          inventoryItemId,
          inventoryName: usage.inventoryName,
          unit: usage.unit,
          quantityPerServing: 0,
        };
        if (current.unit.toLowerCase() !== String(usage.unit).toLowerCase()) {
          throw httpError(409, `Inventory has inconsistent units configured for ${current.inventoryName}. Ask an admin to correct the menu recipe.`);
        }
        current.quantityPerServing = Math.round((current.quantityPerServing + Number(usage.quantityPerServing)) * 1000000) / 1000000;
        perItem.set(key, current);
        if (!inventoryNeeds.has(inventoryItemId)) {
          inventoryNeeds.set(inventoryItemId, { inventoryName: usage.inventoryName, unit: usage.unit, required: 0 });
        }
      };
      const sizeRecipe = recipesBySize.get(line.sizeId) || [];
      const activeRecipe = selectRecipe(sizeRecipe, recipesByProduct.get(Number(line.product.id)) || []);
      line.hasRecipe = activeRecipe.length > 0;
      for (const ingredient of activeRecipe) {
        if (!ingredient.quantityPerServing) throw httpError(409, `The ${line.sizeLabel} recipe for ${line.product.name} has an invalid inventory unit conversion.`);
        addUsage(ingredient, "recipe");
      }
      for (const addon of line.addonPrices) addUsage(addon, "addon");
      line.inventoryConsumptions = [...perItem.values()];
      for (const usage of line.inventoryConsumptions) {
        const stock = inventoryNeeds.get(usage.inventoryItemId);
        stock.required = Math.round((stock.required + usage.quantityPerServing * line.quantity) * 1000000) / 1000000;
      }
    }

    // Enforce cumulative product stock_quantity ONLY for non-recipe lines
    const nonRecipeProductTotals = new Map();
    for (const line of lineItems) {
      if (line.hasRecipe) continue;
      const pid = Number(line.product.id);
      const existing = nonRecipeProductTotals.get(pid) || { product: line.product, totalQty: 0 };
      existing.totalQty += line.quantity;
      nonRecipeProductTotals.set(pid, existing);
    }
    for (const entry of nonRecipeProductTotals.values()) {
      if (Number(entry.product.stock_quantity) < entry.totalQty) {
        throw httpError(409, `${entry.product.name} does not have enough stock for this order.`);
      }
    }

    const runningStockByItem = new Map();
    const inventoryIds = [...inventoryNeeds.keys()].sort((left, right) => left - right);
    if (inventoryIds.length) {
      const marks = inventoryIds.map(() => "?").join(",");
      const [lockedInventory] = await connection.execute(
        `SELECT id, name, unit, quantity, unit_cost FROM inventory_items WHERE id IN (${marks}) ORDER BY id FOR UPDATE`,
        inventoryIds,
      );
      const inventoryById = new Map(lockedInventory.map((item) => [Number(item.id), item]));
      if (inventoryById.size !== inventoryIds.length) throw httpError(409, "A recipe ingredient or add-on is missing from Inventory. Update the menu item before ordering.");
      for (const [inventoryItemId, needed] of inventoryNeeds) {
        const item = inventoryById.get(inventoryItemId);
        if (item.unit.trim().toLowerCase() !== needed.unit.trim().toLowerCase()) {
          throw httpError(409, `${needed.inventoryName} uses a different unit from Inventory. Ask an admin to update the menu item.`);
        }
        needed.inventoryName = item.name;
        needed.quantity = Number(item.quantity);
        needed.unitCost = Number(item.unit_cost || 0);
        runningStockByItem.set(inventoryItemId, needed.quantity);
        if (needed.quantity < needed.required) {
          throw httpError(409, `Not enough ${needed.inventoryName} in Inventory. Need ${needed.required} ${needed.unit}, have ${needed.quantity} ${needed.unit}.`);
        }
      }
    }

    let discountAmount = 0;
    let discountLabel = null;
    const requestedDiscountLabel = String(request.body?.discountLabel || "").trim();
    if (requestedDiscountLabel) {
      const matchedPreset = (bizSettings.discountPresets || []).find(
        (p) => String(p.label || "").trim().toLowerCase() === requestedDiscountLabel.toLowerCase(),
      );
      if (!matchedPreset) {
        throw httpError(400, "Selected discount preset is not configured in Business Settings.");
      }
      discountLabel = matchedPreset.label;
      discountAmount = Math.min(
        subtotal,
        Math.round(((subtotal * Number(matchedPreset.pct || 0)) / 100) * 100) / 100,
      );
    } else if (
      request.body?.discountAmount !== undefined &&
      request.body.discountAmount !== null &&
      Number(request.body.discountAmount) > 0
    ) {
      if (request.authUser.role !== "admin") {
        throw httpError(403, "Only admins may apply custom unconfigured discounts.");
      }
      const parsedDiscount = Number(request.body.discountAmount);
      if (!Number.isFinite(parsedDiscount) || parsedDiscount < 0 || parsedDiscount > subtotal) {
        throw httpError(400, "Discount amount must be between 0 and the order subtotal.");
      }
      discountAmount = Math.round(parsedDiscount * 100) / 100;
      discountLabel = "Custom Admin Discount";
    }

    const netTaxable = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
    const taxAmount = bizSettings.vatEnabled && Number(bizSettings.vatRatePercent) > 0
      ? Math.round(((netTaxable * Number(bizSettings.vatRatePercent)) / 100) * 100) / 100
      : 0;
    const total = Math.round((netTaxable + taxAmount) * 100) / 100;

    if (awaitingGateway && toCentavos(total) < 100) {
      throw httpError(400, "GCash QR payments need a total of at least ₱1.00.");
    }
    const tendered = paymentMethod === "Cash" ? Number(request.body.cashTendered ?? total) : null;
    if (tendered != null && (!Number.isFinite(tendered) || tendered < total)) throw httpError(400, "Cash tendered must cover the order total.");
    const change = tendered == null ? null : Math.round((tendered - total) * 100) / 100;
    const cashierName = request.authUser?.displayName || (request.authUser?.role === "admin" ? "Admin (Owner)" : "Cashier 1");
    const [created] = await connection.execute(
      `INSERT INTO orders (
         order_number, customer_name, order_type, order_status, payment_status, payment_method,
         subtotal, discount_amount, discount_label, tax_amount, total, cash_tendered, change_due, paid_at, created_by, cashier_name,
         station_name, notes, paid_by, session_id, client_request_id
       ) VALUES (?, ?, ?, 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ${awaitingGateway ? "NULL" : "CURRENT_TIMESTAMP"}, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderNumber,
        customer,
        type,
        awaitingGateway ? "Unpaid" : "Paid",
        paymentMethod,
        subtotal,
        discountAmount,
        discountLabel,
        taxAmount,
        total,
        tendered,
        change,
        request.authUser.sub,
        cashierName,
        stationName,
        orderNotes,
        awaitingGateway ? null : request.authUser.sub,
        sessionId,
        cleanClientRequestId,
      ],
    );

    if (awaitingGateway) {
      const [pendingPayment] = await connection.execute(
        `INSERT INTO payment_transactions (order_id, provider, amount_centavos, status, created_by)
         VALUES (?, 'paymongo', ?, 'creating', ?)`,
        [created.insertId, toCentavos(total), request.authUser.sub],
      );
      gatewayTransactionId = Number(pendingPayment.insertId);
    }

    await connection.execute(
      `INSERT INTO order_status_events (order_id, from_status, to_status, changed_by, actor_name_snapshot, reason)
       VALUES (?, NULL, 'Pending', ?, ?, 'Order created')`,
      [created.insertId, request.authUser.sub, cashierName],
    );

    // Every ingredient decrement in one statement (was one UPDATE per ingredient). The rows are
    // already locked FOR UPDATE above, so the guard stays a safety net, as it was before.
    await decrementGuarded(
      connection,
      "inventory_items",
      "quantity",
      [...inventoryNeeds].filter(([, need]) => need.required > 0).map(([inventoryItemId, need]) => [inventoryItemId, need.required]),
      "Inventory stock changed while the order was being placed. Please try again.",
    );

    let orderTotalCogs = 0;
    const consumptionRows = [];
    const movementRows = [];
    const addonRows = [];
    // Only non-recipe products track stock via menu_products.stock_quantity (recipe items track
    // ingredients). One guarded decrement per product for the whole order (was one UPDATE per line).
    await decrementGuarded(
      connection,
      "menu_products",
      "stock_quantity",
      [...nonRecipeProductTotals].map(([productId, entry]) => [productId, entry.totalQty]),
      "A menu item's stock changed while the order was being placed. Please try again.",
    );

    const preparedLines = lineItems.map((line) => {
      const lineConsumptions = line.inventoryConsumptions.map((ingredient) => {
        const quantityUsed = Math.round(ingredient.quantityPerServing * line.quantity * 1000000) / 1000000;
        const unitCostSnapshot = Number(inventoryNeeds.get(ingredient.inventoryItemId)?.unitCost || 0);
        const lineCost = Number((quantityUsed * unitCostSnapshot).toFixed(4));
        return {
          ...ingredient,
          quantityUsed,
          unitCostSnapshot,
          lineCost,
        };
      });
      const totalLineCost = lineConsumptions.reduce((sum, c) => sum + c.lineCost, 0);
      const productCostPrice = Number(line.product.cost_price || 0);
      let itemUnitCostSnapshot = null;
      if (lineConsumptions.length > 0 && totalLineCost > 0 && line.quantity > 0) {
        itemUnitCostSnapshot = Number((totalLineCost / line.quantity).toFixed(4));
        orderTotalCogs += totalLineCost;
      } else if (productCostPrice > 0 && lineConsumptions.length === 0) {
        // Only a product with no recipe at all uses its flat cost price. A recipe whose
        // ingredients have no cost yet stays uncosted (and is flagged as such), instead of mixing
        // in a cost that no inventory stands behind.
        itemUnitCostSnapshot = Number(productCostPrice.toFixed(4));
        orderTotalCogs += productCostPrice * line.quantity;
      }

      return { line, lineConsumptions, itemUnitCostSnapshot };
    });

    // Every order line in one INSERT, then their ids in one SELECT (was one INSERT per line).
    // Rows from one INSERT get increasing AUTO_INCREMENT ids in VALUES order, so ORDER BY id
    // lines the ids back up with preparedLines.
    await connection.query(
      `INSERT INTO order_items (order_id, product_id, product_name_snapshot, category_name_snapshot, quantity, size_label, flavor_label, sugar_level, unit_price, unit_cost_snapshot, instructions)
       VALUES ?`,
      [preparedLines.map(({ line, itemUnitCostSnapshot }) => [created.insertId, line.product.id, line.product.name, line.product.category || "Menu item", line.quantity, line.sizeLabel, line.flavorLabel, line.sugarLevel, line.unitPrice, itemUnitCostSnapshot, line.instructions])],
    );
    const [itemIdRows] = await connection.execute(
      "SELECT id FROM order_items WHERE order_id = ? ORDER BY id ASC",
      [created.insertId],
    );
    if (itemIdRows.length !== preparedLines.length) {
      throw httpError(500, "Some order lines were not saved. Please try again.");
    }

    preparedLines.forEach(({ line, lineConsumptions }, lineIndex) => {
      const orderItemId = Number(itemIdRows[lineIndex].id);
      for (const ingredient of lineConsumptions) {
        consumptionRows.push([
          created.insertId,
          orderItemId,
          orderNumber,
          line.product.name,
          ingredient.inventoryItemId,
          ingredient.inventoryName,
          ingredient.quantityUsed,
          ingredient.unit,
          ingredient.unitCostSnapshot,
          ingredient.lineCost,
          ingredient.source,
        ]);
        const beforeQuantity = runningStockByItem.get(ingredient.inventoryItemId) ?? 0;
        const afterQuantity = Math.round((beforeQuantity - ingredient.quantityUsed) * 1000000) / 1000000;
        runningStockByItem.set(ingredient.inventoryItemId, afterQuantity);
        movementRows.push([
          ingredient.inventoryItemId,
          request.authUser.sub,
          "usage",
          -ingredient.quantityUsed,
          `Order ${orderNumber}: ${line.product.name} × ${line.quantity}`,
          ingredient.inventoryName,
          cashierName,
          beforeQuantity,
          afterQuantity,
          ingredient.unit,
          created.insertId,
          sessionId,
        ]);
      }
      for (const addon of line.addonPrices) {
        addonRows.push([orderItemId, addon.label, addon.price]);
      }
    });

    if (consumptionRows.length > 0) {
      await connection.query(
        `INSERT INTO order_inventory_consumptions
           (order_id, order_item_id, order_number, product_name_snapshot, inventory_item_id, inventory_item_name_snapshot, quantity_used, unit, unit_cost_snapshot, line_cost, source)
         VALUES ?
         ON DUPLICATE KEY UPDATE
           quantity_used = quantity_used + VALUES(quantity_used),
           line_cost = line_cost + VALUES(line_cost)`,
        [consumptionRows],
      );
    }
    if (movementRows.length > 0) {
      await connection.query(
        `INSERT INTO inventory_movements (
           inventory_item_id, user_id, movement_type, quantity_change, note,
           item_name_snapshot, actor_name_snapshot, before_quantity, after_quantity, unit, order_id, session_id
         ) VALUES ?`,
        [movementRows],
      );
    }
    if (addonRows.length > 0) {
      await connection.query(
        "INSERT INTO order_item_addons (order_item_id, addon_name_snapshot, addon_price_snapshot) VALUES ?",
        [addonRows],
      );
    }

    // A gateway order posts its sale when PayMongo confirms it (recordOrderPayment).
    if (!awaitingGateway) await postOrderSaleAndCogs(connection, {
      orderId: created.insertId,
      orderNumber,
      total,
      subtotal,
      discountAmount,
      taxAmount,
      paymentMethod,
      totalCogs: orderTotalCogs,
      sessionId,
      userId: request.authUser.sub,
    });

    await connection.commit();
    txOpen = false;
  } catch (error) {
    if (txOpen) {
      await connection.rollback();
    }
    if (error.code === "ER_DUP_ENTRY" && cleanClientRequestId) {
      const [[existingOrder]] = await pool.execute(
        "SELECT id, order_number FROM orders WHERE created_by = ? AND client_request_id = ? LIMIT 1",
        [request.authUser.sub, cleanClientRequestId],
      );
      if (existingOrder) {
        const loaded = await loadOrderByNumber(existingOrder.order_number, {
          includeCost: request.authUser.role === "admin",
        });
        if (
          !awaitingGateway &&
          loaded &&
          loaded.type === type &&
          loaded.paymentMethod === paymentMethod &&
          (loaded.items?.length || 0) === validatedItems.length
        ) {
          return { status: 200, order: loaded, gatewayTransactionId: null };
        }
        throw httpError(409, "Client request ID was already used for a different order.");
      }
    }
    throw error;
  } finally {
    connection.release();
  }
  return {
    status: 201,
    order: await loadOrderByNumber(orderNumber, {
      includeCost: request.authUser.role === "admin",
    }),
    gatewayTransactionId,
  };
}

router.patch("/:orderNumber/status", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const actorId = request.authUser.sub;
  const actorName = request.authUser?.displayName || request.authUser?.username || "Staff";
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[order]] = await connection.execute(
      "SELECT id, order_status FROM orders WHERE order_number = ? FOR UPDATE",
      [request.params.orderNumber],
    );
    if (!order) throw httpError(404, "Order not found.");
    if (order.order_status === "Cancelled") throw httpError(409, "Cancelled orders cannot be modified.");
    const current = orderFlow.indexOf(order.order_status);
    const target = orderFlow.indexOf(request.body?.status);
    if (current < 0 || target <= current) {
      throw httpError(409, "Orders can only advance forward.");
    }
    const nextStatus = request.body.status;
    if (nextStatus === "Completed") {
      await connection.execute(
        "UPDATE orders SET order_status = ?, completed_by = ?, completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP) WHERE id = ?",
        [nextStatus, actorId, order.id],
      );
    } else {
      await connection.execute(
        "UPDATE orders SET order_status = ? WHERE id = ?",
        [nextStatus, order.id],
      );
    }
    await connection.execute(
      `INSERT INTO order_status_events (order_id, from_status, to_status, changed_by, actor_name_snapshot)
       VALUES (?, ?, ?, ?, ?)`,
      [order.id, order.order_status, nextStatus, actorId, actorName],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  response.json(await loadOrderByNumber(request.params.orderNumber, {
    includeCost: request.authUser.role === "admin",
  }));
});

router.patch("/:orderNumber/confirm", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const actorId = request.authUser.sub;
  const actorName = request.authUser?.displayName || request.authUser?.username || "Staff";
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[order]] = await connection.execute(
      "SELECT id, order_status, confirmed_at FROM orders WHERE order_number = ? FOR UPDATE",
      [request.params.orderNumber],
    );
    if (!order) throw httpError(404, "Order not found.");
    if (order.order_status === "Cancelled") throw httpError(409, "Cancelled orders cannot be modified.");
    await connection.execute(
      "UPDATE orders SET confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP), confirmed_by = COALESCE(confirmed_by, ?) WHERE id = ?",
      [actorId, order.id],
    );
    if (!order.confirmed_at) {
      await connection.execute(
        `INSERT INTO order_status_events (order_id, from_status, to_status, changed_by, actor_name_snapshot, reason)
         VALUES (?, ?, ?, ?, ?, 'Order confirmed')`,
        [order.id, order.order_status, order.order_status, actorId, actorName],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  response.json(await loadOrderByNumber(request.params.orderNumber, {
    includeCost: request.authUser.role === "admin",
  }));
});

router.patch("/:orderNumber/payment", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const rawMethod = request.body?.paymentMethod;
  if (rawMethod !== undefined && !paymentMethods.includes(rawMethod)) {
    throw httpError(400, "Invalid payment method.");
  }
  const actorId = request.authUser.sub;
  const actorName = request.authUser?.displayName || request.authUser?.username || "Staff";
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [[order]] = await connection.execute(
      "SELECT id, order_number, order_status, payment_status, payment_method, subtotal, discount_amount, tax_amount, total, cash_tendered, change_due, paid_at, owner_confirmed_at, session_id FROM orders WHERE order_number = ? FOR UPDATE",
      [request.params.orderNumber],
    );
    if (!order) throw httpError(404, "Order not found.");
    if (order.order_status === "Cancelled") throw httpError(409, "Cancelled orders cannot be modified.");
    if (order.payment_status === "Paid" || order.owner_confirmed_at != null) {
      throw httpError(409, "Paid or owner-confirmed orders cannot be altered directly. Use an admin adjustment/void.");
    }
    // An order waiting on its GCash QR is settled only by PayMongo (paymentSettlementService).
    await assertNotAwaitingGateway(connection, order.order_number);

    const nextMethod = rawMethod || order.payment_method || "Cash";
    const orderTotal = Number(order.total || 0);
    let nextTendered = order.cash_tendered == null ? null : Number(order.cash_tendered);
    let nextChange = order.change_due == null ? null : Number(order.change_due);

    if (nextMethod === "Cash") {
      if (request.body?.cashTendered !== undefined && request.body.cashTendered !== null && request.body.cashTendered !== "") {
        const parsedTendered = Number(request.body.cashTendered);
        if (!Number.isFinite(parsedTendered) || parsedTendered < orderTotal) {
          throw httpError(400, "Cash tendered must cover the order total.");
        }
        nextTendered = parsedTendered;
        nextChange = Math.round((parsedTendered - orderTotal) * 100) / 100;
      } else if (nextTendered == null) {
        nextTendered = orderTotal;
        nextChange = 0;
      }
    } else {
      nextTendered = null;
      nextChange = null;
    }

    await recordOrderPayment(connection, order, {
      method: nextMethod,
      tendered: nextTendered,
      change: nextChange,
      actorId,
      actorName,
    });

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  response.json(await loadOrderByNumber(request.params.orderNumber, {
    includeCost: request.authUser.role === "admin",
  }));
});

router.post("/:orderNumber/void", requireAuth, requireRole("admin"), async (request, response) => {
  const reason = String(request.body?.reason || "").trim();
  if (reason.length < 3 || reason.length > 255) {
    throw httpError(400, "A void reason between 3 and 255 characters is required.");
  }
  const restoreStock = request.body?.restoreStock !== false;
  const actorId = request.authUser.sub;
  const actorName = request.authUser?.displayName || request.authUser?.username || "Admin";
  response.json(await executeVoidOrder({
    orderNumber: request.params.orderNumber,
    reason,
    restoreStock,
    actorId,
    actorName,
  }));
});

router.post("/:orderNumber/items/:itemId/revert", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const reason = String(request.body?.reason || "").trim();
  if (reason.length < 3 || reason.length > 255) {
    throw httpError(400, "A revert reason between 3 and 255 characters is required.");
  }
  const authPassword = String(request.body?.authorizationPassword ?? request.body?.adminPassword ?? "");
  if (authPassword && Buffer.byteLength(authPassword, "utf8") > 72) {
    throw httpError(400, "Authorization password must not exceed 72 bytes.");
  }
  const restoreStock = request.body?.restoreStock !== false;
  const cleanClientRequestId = parseOptionalClientRequestId(request.body?.clientRequestId);
  const actorId = request.authUser.sub;
  const actorName = request.authUser?.displayName || request.authUser?.username || (request.authUser.role === "admin" ? "Admin" : "Staff");
  // Changing items would make the order total differ from the amount on its open GCash QR.
  await assertNotAwaitingGateway(pool, request.params.orderNumber);

  response.json(await executeOrderItemRevert({
    orderNumber: request.params.orderNumber,
    itemId: request.params.itemId,
    reason,
    authPassword,
    restoreStock,
    requestedQty: request.body?.quantity,
    cleanClientRequestId,
    actorId,
    actorName,
    actorRole: request.authUser.role,
  }));
});

router.delete("/:orderNumber", requireAuth, requireRole("admin", "staff"), async (_request, response) => {
  response.status(405).json({
    message: "Orders cannot be permanently deleted. Use Void Order (Cancelled) instead.",
  });
});

export default router;
