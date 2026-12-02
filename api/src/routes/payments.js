import { Router } from "express";
import pool from "../database.js";
import { httpError, requireAuth, requireRole } from "../middleware/auth.js";
import { loadOrderByNumber } from "../services/ordersQueryService.js";
import {
  closeUnpaidTransaction,
  isPastExpiry,
  settleIntent,
} from "../services/paymentSettlementService.js";
import {
  createQrPhIntent,
  isGcashGatewayEnabled,
  qrExpirySeconds,
} from "../services/paymongoClient.js";
import { placeOrder } from "./orders.js";

// GCash auto-detect through PayMongo QR Ph (docs/GCASH_PAYMONGO_IMPLEMENTATION_PLAN.md).
const router = Router();

function actorNameOf(request) {
  return request.authUser?.displayName || request.authUser?.username || "Staff";
}

function parsePaymentId(raw) {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(400, "Invalid payment id.");
  return id;
}

async function loadTransaction(id) {
  const [[tx]] = await pool.execute(
    `SELECT pt.id, pt.status, pt.amount_centavos, pt.provider_intent_id, pt.qr_expires_at, pt.review_reason,
            pt.created_by, o.order_number
       FROM payment_transactions pt
       JOIN orders o ON o.id = pt.order_id
      WHERE pt.id = ?`,
    [id],
  );
  if (!tx) throw httpError(404, "Payment not found.");
  return tx;
}

async function describe(tx, request) {
  const body = {
    paymentId: Number(tx.id),
    status: tx.status,
    orderNumber: tx.order_number,
    amount: Number(tx.amount_centavos) / 100,
    expiresAt: tx.qr_expires_at ? new Date(tx.qr_expires_at).toISOString() : null,
  };
  if (tx.status === "paid") {
    body.order = await loadOrderByNumber(tx.order_number, {
      includeCost: request.authUser.role === "admin",
    });
  }
  if (tx.status === "needs_review") body.reviewReason = tx.review_reason;
  return body;
}

router.get("/config", requireAuth, requireRole("admin", "staff"), async (_request, response) => {
  response.json({ gcashGatewayEnabled: isGcashGatewayEnabled(), qrExpirySeconds: qrExpirySeconds() });
});

// Save the order Unpaid (stock held, off the kitchen queue) and make a QR for its exact total.
router.post("/gcash", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  if (!isGcashGatewayEnabled()) throw httpError(409, "GCash QR payments are turned off on this server.");

  const { order, gatewayTransactionId } = await placeOrder(request, { awaitingGateway: true });
  if (!gatewayTransactionId) throw httpError(409, "This order was already placed.");

  let qr;
  try {
    qr = await createQrPhIntent({
      amountCentavos: Math.round(Number(order.total) * 100),
      description: `Amaya order #${order.id}`,
      metadata: { order_number: String(order.id), payment_id: String(gatewayTransactionId) },
      billingName: order.customer,
    });
  } catch (error) {
    // No QR: release the order and its stock, then report the problem.
    await closeUnpaidTransaction(gatewayTransactionId, {
      outcome: "failed",
      reason: "GCash QR could not be created",
      actorId: request.authUser.sub,
      actorName: actorNameOf(request),
      skipRemoteCheck: true,
    }).catch((closeError) => console.warn("Could not release a failed GCash order:", closeError.message));
    throw error;
  }

  const [updated] = await pool.execute(
    `UPDATE payment_transactions
        SET provider_intent_id = ?, livemode = ?, status = 'pending',
            qr_expires_at = NOW() + INTERVAL ? SECOND
      WHERE id = ? AND status = 'creating'`,
    [qr.intentId, qr.livemode, qrExpirySeconds(), gatewayTransactionId],
  );
  if (updated.affectedRows !== 1) {
    throw httpError(409, "This GCash payment was closed while its QR was being made. Start again.");
  }

  const tx = await loadTransaction(gatewayTransactionId);
  response.status(201).json({ ...(await describe(tx, request)), qrImageDataUri: qr.qrImageDataUri });
});

// The checkout screen polls this every few seconds. Re-reads PayMongo while the QR is open, so a
// payment is detected even if the webhook is late or can't reach this server.
router.get("/:paymentId", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const id = parsePaymentId(request.params.paymentId);
  let tx = await loadTransaction(id);
  if (tx.status === "pending" && tx.provider_intent_id) {
    const { remote } = await settleIntent(tx.provider_intent_id);
    tx = await loadTransaction(id);
    if (tx.status === "pending" && isPastExpiry(tx) && remote.status !== "processing") {
      await closeUnpaidTransaction(id, { outcome: "expired", reason: "GCash QR expired unpaid" });
      tx = await loadTransaction(id);
    }
  }
  response.json(await describe(tx, request));
});

router.post("/:paymentId/cancel", requireAuth, requireRole("admin", "staff"), async (request, response) => {
  const id = parsePaymentId(request.params.paymentId);
  const tx = await loadTransaction(id);
  if (tx.status === "paid") throw httpError(409, "This GCash payment already went through. It can't be cancelled.");
  await closeUnpaidTransaction(id, {
    outcome: "cancelled",
    reason: "GCash QR cancelled at checkout",
    actorId: request.authUser.sub,
    actorName: actorNameOf(request),
  });
  response.json(await describe(await loadTransaction(id), request));
});

export default router;
