import pool from "../database.js";
import { httpError } from "../middleware/auth.js";
import { markChanged } from "../utils/changeFeed.js";
import { postOrderSaleAndCogs } from "../utils/ledgerService.js";
import { executeVoidOrder } from "./ordersReversalService.js";
import { getPaymentIntent } from "./paymongoClient.js";

// GCash-through-PayMongo settlement (migration 059). The only code that turns a gateway order Paid.
//
// Rules:
// - Never trust a webhook body or the browser: every decision re-reads the intent from PayMongo.
// - Paid only when the intent succeeded with exactly the amount the QR was made for, the order
//   is still open and Unpaid, and its total still equals that amount. Anything else that has money
//   behind it becomes needs_review and every admin is notified to sort it out by hand.
// - The payment_transactions row is locked FOR UPDATE, so the webhook and the staff poll can race
//   and the order is still settled once.

export const AWAITING_GATEWAY_STATUSES = Object.freeze(["creating", "pending"]);
const UNSETTLED_STATUSES = new Set(AWAITING_GATEWAY_STATUSES);
const EXPIRY_GRACE_SECONDS = 60;
const STALE_CREATING_SECONDS = 120;
export const GATEWAY_ACTOR_NAME = "GCash (PayMongo)";

let paymentTablesKnownReady = false;

/** True once migration 059 is applied. Cached after the first positive answer. */
export async function paymentTablesReady(db = pool) {
  if (paymentTablesKnownReady) return true;
  const [[row]] = await db.execute(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_transactions'`,
  );
  paymentTablesKnownReady = Number(row?.n || 0) > 0;
  return paymentTablesKnownReady;
}

export function toCentavos(amount) {
  return Math.round(Number(amount) * 100);
}

/** Refuse manual payment or edits on an order whose GCash QR is still open. */
export async function assertNotAwaitingGateway(db, orderNumber) {
  if (!(await paymentTablesReady(db))) return;
  const [[row]] = await db.execute(
    `SELECT pt.id FROM payment_transactions pt
       JOIN orders o ON o.id = pt.order_id
      WHERE o.order_number = ? AND pt.status IN ('creating', 'pending')
      LIMIT 1`,
    [orderNumber],
  );
  if (row) {
    throw httpError(409, "This order is waiting for its GCash QR payment. Wait for it, or cancel the QR first.");
  }
}

/**
 * Mark an open Unpaid order Paid and post its sale + COGS to the ledger. Shared by the manual
 * PATCH /orders/:n/payment route and gateway settlement. `order` must be locked FOR UPDATE and
 * carry id, order_number, order_status, session_id, subtotal, discount_amount, tax_amount, total.
 */
export async function recordOrderPayment(connection, order, {
  method,
  tendered = null,
  change = null,
  actorId,
  actorName,
  reason = `Payment recorded (${method})`,
}) {
  await connection.execute(
    `UPDATE orders
        SET payment_status = 'Paid',
            payment_method = ?,
            cash_tendered = ?,
            change_due = ?,
            paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
            paid_by = COALESCE(paid_by, ?)
      WHERE id = ?`,
    [method, tendered, change, actorId, order.id],
  );
  await connection.execute(
    `INSERT INTO order_status_events (order_id, from_status, to_status, changed_by, actor_name_snapshot, reason)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [order.id, order.order_status, order.order_status, actorId, actorName, reason],
  );

  const [[cogsRow]] = await connection.execute(
    `SELECT COALESCE((SELECT SUM(line_cost) FROM order_inventory_consumptions WHERE order_id = ? AND reversed_at IS NULL), 0) AS inv_cogs,
            COALESCE((
              SELECT SUM(oi.quantity * COALESCE(oi.unit_cost_snapshot, 0))
                FROM order_items oi
               WHERE oi.order_id = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM order_inventory_consumptions oic
                    WHERE oic.order_item_id = oi.id AND COALESCE(oic.line_cost, 0) > 0 AND oic.reversed_at IS NULL
                 )
            ), 0) AS direct_cogs`,
    [order.id, order.id],
  );
  const orderTotal = Number(order.total || 0);
  await postOrderSaleAndCogs(connection, {
    orderId: order.id,
    orderNumber: order.order_number,
    total: orderTotal,
    subtotal: Number(order.subtotal ?? orderTotal),
    discountAmount: Number(order.discount_amount ?? 0),
    taxAmount: Number(order.tax_amount ?? 0),
    paymentMethod: method,
    totalCogs: Number(cogsRow?.inv_cogs || 0) + Number(cogsRow?.direct_cogs || 0),
    sessionId: order.session_id ? Number(order.session_id) : null,
    userId: actorId,
  });
}

async function notifyAdmins(connection, { eventKey, title, message }) {
  await connection.execute(
    `INSERT INTO notifications (user_id, event_key, type, title, message)
     SELECT id, ?, 'payment_review', ?, ?
       FROM users
      WHERE is_active = TRUE AND role = 'admin'
     ON DUPLICATE KEY UPDATE event_key = VALUES(event_key)`,
    [String(eventKey).slice(0, 120), String(title).slice(0, 180), String(message).slice(0, 1000)],
  );
}

/**
 * Apply PayMongo's real intent state (from getPaymentIntent) to our records.
 * Returns the transaction status after applying.
 */
export async function applyIntentState(intentId, remote) {
  const connection = await pool.getConnection();
  let changed = false;
  try {
    await connection.beginTransaction();
    const [[tx]] = await connection.execute(
      "SELECT * FROM payment_transactions WHERE provider_intent_id = ? FOR UPDATE",
      [intentId],
    );
    if (!tx) {
      await connection.rollback();
      return null;
    }
    const succeeded = remote?.status === "succeeded" && remote.payment;
    if (!succeeded || tx.status === "paid" || tx.status === "needs_review") {
      await connection.rollback();
      return tx.status;
    }

    const [[order]] = await connection.execute(
      `SELECT id, order_number, order_status, payment_status, session_id, subtotal, discount_amount, tax_amount, total
         FROM orders WHERE id = ? FOR UPDATE`,
      [tx.order_id],
    );
    const expected = Number(tx.amount_centavos);
    const problems = [];
    if (remote.currency !== "PHP" || remote.payment.currency !== "PHP") problems.push("currency is not PHP");
    if (remote.amount !== expected || remote.payment.amount !== expected) {
      problems.push(`paid ₱${(remote.payment.amount / 100).toFixed(2)} but the QR was for ₱${(expected / 100).toFixed(2)}`);
    }
    if (!order) problems.push("order not found");
    else {
      if (toCentavos(order.total) !== expected) problems.push("the order total changed after the QR was made");
      if (order.order_status === "Cancelled") problems.push("the order was already voided");
      if (order.payment_status !== "Unpaid") problems.push("the order was already marked paid");
    }
    if (!UNSETTLED_STATUSES.has(tx.status)) problems.push(`the QR was already ${tx.status}`);

    const fee = Number.isSafeInteger(remote.payment.fee) && remote.payment.fee >= 0 ? remote.payment.fee : null;
    if (problems.length) {
      const reason = problems.join("; ").slice(0, 255);
      await connection.execute(
        `UPDATE payment_transactions
            SET status = 'needs_review', review_reason = ?, provider_payment_id = ?, fee_centavos = ?,
                livemode = ?, paid_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [reason, remote.payment.id, fee, remote.livemode, tx.id],
      );
      await notifyAdmins(connection, {
        eventKey: `gcash-review-${tx.id}`,
        title: `GCash payment needs review${order ? ` (Order #${order.order_number})` : ""}`,
        message: `PayMongo received ₱${(remote.payment.amount / 100).toFixed(2)} (payment ${remote.payment.id}), but ${reason}. An admin must check it in the PayMongo dashboard and settle the order by hand.`,
      });
      await connection.commit();
      changed = true;
      return "needs_review";
    }

    await recordOrderPayment(connection, order, {
      method: "GCash",
      actorId: tx.created_by,
      actorName: GATEWAY_ACTOR_NAME,
      reason: `GCash payment confirmed by PayMongo (${remote.payment.id})`,
    });
    await connection.execute(
      `UPDATE payment_transactions
          SET status = 'paid', provider_payment_id = ?, fee_centavos = ?, livemode = ?, paid_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [remote.payment.id, fee, remote.livemode, tx.id],
    );
    await connection.commit();
    changed = true;
    return "paid";
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
    if (changed) markChanged();
  }
}

/** Fetch the intent from PayMongo and apply it. */
export async function settleIntent(intentId) {
  const remote = await getPaymentIntent(intentId);
  const status = await applyIntentState(intentId, remote);
  return { status, remote };
}

/**
 * Close an unpaid QR: void the order (stock restored) and mark the row expired/cancelled/failed.
 * Refuses when PayMongo says the money arrived or is still processing (settles it instead).
 */
export async function closeUnpaidTransaction(txId, { outcome, reason, actorId, actorName, skipRemoteCheck = false }) {
  const [[tx]] = await pool.execute(
    `SELECT pt.*, o.order_number FROM payment_transactions pt JOIN orders o ON o.id = pt.order_id WHERE pt.id = ?`,
    [txId],
  );
  if (!tx) throw httpError(404, "Payment not found.");
  if (!UNSETTLED_STATUSES.has(tx.status)) return tx.status;

  if (tx.provider_intent_id && !skipRemoteCheck) {
    const remote = await getPaymentIntent(tx.provider_intent_id);
    if (remote.status === "succeeded") {
      return (await applyIntentState(tx.provider_intent_id, remote)) || tx.status;
    }
    if (remote.status === "processing") {
      throw httpError(409, "PayMongo is still processing this payment. Wait a moment.");
    }
  }

  // Claim the row first so a concurrent close can't void twice.
  const [claim] = await pool.execute(
    `UPDATE payment_transactions SET status = ?, review_reason = ?
      WHERE id = ? AND status IN ('creating', 'pending')`,
    [outcome, String(reason).slice(0, 255), tx.id],
  );
  if (claim.affectedRows !== 1) {
    const [[fresh]] = await pool.execute("SELECT status FROM payment_transactions WHERE id = ?", [tx.id]);
    return fresh?.status || tx.status;
  }

  try {
    await executeVoidOrder({
      orderNumber: tx.order_number,
      reason: String(reason).slice(0, 255),
      restoreStock: true,
      actorId: actorId ?? tx.created_by,
      actorName: actorName || GATEWAY_ACTOR_NAME,
    });
  } catch (error) {
    if (error?.status !== 409) {
      // Void failed: put the row back so the sweeper retries, and surface the error.
      await pool.execute(
        "UPDATE payment_transactions SET status = ?, review_reason = NULL WHERE id = ? AND status = ?",
        [tx.status, tx.id, outcome],
      );
      throw error;
    }
  }
  markChanged();
  return outcome;
}

/** Background sweep: settle or close QRs whose time ran out (covers missed webhooks). */
export async function sweepExpiredGatewayPayments() {
  if (!(await paymentTablesReady())) return { closed: 0, settled: 0 };
  const [rows] = await pool.execute(
    `SELECT id, status, provider_intent_id FROM payment_transactions
      WHERE (status = 'pending' AND qr_expires_at < (NOW() - INTERVAL ${EXPIRY_GRACE_SECONDS} SECOND))
         OR (status = 'creating' AND created_at < (CURRENT_TIMESTAMP - INTERVAL ${STALE_CREATING_SECONDS} SECOND))
      ORDER BY id ASC
      LIMIT 50`,
  );
  let closed = 0;
  let settled = 0;
  for (const row of rows) {
    try {
      const outcome = await closeUnpaidTransaction(row.id, {
        outcome: row.status === "creating" ? "failed" : "expired",
        reason: row.status === "creating" ? "GCash QR was never created" : "GCash QR expired unpaid",
      });
      if (outcome === "paid" || outcome === "needs_review") settled += 1;
      else if (outcome === "expired" || outcome === "failed") closed += 1;
    } catch (error) {
      console.warn(`GCash payment sweep skipped transaction ${row.id}:`, error.message);
    }
  }
  return { closed, settled };
}

export function isPastExpiry(tx, nowMs = Date.now()) {
  if (!tx?.qr_expires_at) return false;
  return new Date(tx.qr_expires_at).getTime() + EXPIRY_GRACE_SECONDS * 1000 < nowMs;
}
