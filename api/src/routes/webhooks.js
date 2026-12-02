import express, { Router } from "express";
import process from "node:process";
import pool from "../database.js";
import {
  closeUnpaidTransaction,
  paymentTablesReady,
  settleIntent,
} from "../services/paymentSettlementService.js";
import {
  extractIntentIdFromEvent,
  verifyWebhookSignature,
} from "../services/paymongoClient.js";

// PayMongo webhook. Public (no login), so it trusts nothing it is sent:
// 1. The Paymongo-Signature HMAC over the raw body must match PAYMONGO_WEBHOOK_SECRET.
// 2. The event only names an intent; its real state is re-read from PayMongo before acting.
// 3. Each event id is recorded once, so retries are no-ops.
const router = Router();

router.post("/paymongo", express.raw({ type: "*/*", limit: "1mb" }), async (request, response) => {
  const secret = String(process.env.PAYMONGO_WEBHOOK_SECRET || "").trim();
  const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
  if (!verifyWebhookSignature(rawBody, request.get("Paymongo-Signature"), secret)) {
    return response.status(401).json({ error: "Invalid signature." });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return response.status(400).json({ error: "Invalid JSON." });
  }
  const eventId = String(event?.data?.id || "").slice(0, 64);
  const eventType = String(event?.data?.attributes?.type || "").slice(0, 64);
  if (!eventId || !eventType) return response.status(400).json({ error: "Not a PayMongo event." });
  if (!(await paymentTablesReady())) return response.status(503).json({ error: "Database update required." });

  const [[seen]] = await pool.execute(
    "SELECT provider_event_id FROM payment_webhook_events WHERE provider_event_id = ?",
    [eventId],
  );
  if (seen) return response.json({ received: true, duplicate: true });

  const intentId = extractIntentIdFromEvent(event);
  if (intentId) {
    const [[tx]] = await pool.execute(
      "SELECT id, status FROM payment_transactions WHERE provider_intent_id = ?",
      [intentId],
    );
    if (tx) {
      if (eventType === "payment.paid") {
        await settleIntent(intentId);
      } else if (eventType === "qrph.expired" && tx.status === "pending") {
        // closeUnpaidTransaction re-checks PayMongo first: if the money arrived, it settles instead.
        await closeUnpaidTransaction(tx.id, { outcome: "expired", reason: "GCash QR expired unpaid" });
      }
    }
  }

  // Recorded after processing: if processing failed, PayMongo's retry is handled again.
  await pool.execute(
    "INSERT IGNORE INTO payment_webhook_events (provider_event_id, event_type) VALUES (?, ?)",
    [eventId, eventType],
  );
  return response.json({ received: true });
});

export default router;
