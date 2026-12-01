import { createHmac, timingSafeEqual } from "node:crypto";
import process from "node:process";
import { httpError } from "../middleware/auth.js";

// Thin PayMongo client for QR Ph (https://docs.paymongo.com/docs/payment-acceptance-qr-ph-api).
// Server-side only: the secret key never leaves the API and is never logged.

const API_BASE = "https://api.paymongo.com/v1";
const REQUEST_TIMEOUT_MS = 15_000;
export const QR_EXPIRY_MIN_SECONDS = 60;
export const QR_EXPIRY_MAX_SECONDS = 9000;
const DEFAULT_QR_EXPIRY_SECONDS = 300;
const WEBHOOK_TOLERANCE_SECONDS = 300;

export function isGcashGatewayEnabled() {
  return String(process.env.GCASH_GATEWAY_ENABLED || "").trim().toLowerCase() === "true"
    && Boolean(String(process.env.PAYMONGO_SECRET_KEY || "").trim());
}

export function qrExpirySeconds() {
  const raw = Number(process.env.PAYMONGO_QR_EXPIRY_SECONDS || DEFAULT_QR_EXPIRY_SECONDS);
  if (!Number.isFinite(raw)) return DEFAULT_QR_EXPIRY_SECONDS;
  return Math.min(QR_EXPIRY_MAX_SECONDS, Math.max(QR_EXPIRY_MIN_SECONDS, Math.round(raw)));
}

function authHeader() {
  const key = String(process.env.PAYMONGO_SECRET_KEY || "").trim();
  if (!key) throw httpError(503, "GCash payments are not set up on this server.");
  return `Basic ${Buffer.from(`${key}:`).toString("base64")}`;
}

async function paymongoRequest(method, path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Authorization: authHeader(),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.status) throw error;
    throw httpError(502, "Could not reach PayMongo. Check the internet connection and try again.");
  } finally {
    clearTimeout(timer);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    // PayMongo errors look like { errors: [{ code, detail }] }. Pass the detail on, never the key.
    const detail = Array.isArray(payload?.errors) && payload.errors[0]?.detail
      ? String(payload.errors[0].detail).slice(0, 300)
      : `HTTP ${response.status}`;
    throw httpError(502, `PayMongo refused the request: ${detail}`);
  }
  return payload;
}

function toQrDataUri(imageUrl) {
  const value = String(imageUrl || "").trim();
  if (!value) return null;
  if (value.startsWith("data:")) return value;
  return `data:image/png;base64,${value}`;
}

/**
 * Create a QR Ph code for an exact amount: payment intent -> qrph payment method -> attach.
 * Returns { intentId, qrImageDataUri, livemode }.
 */
export async function createQrPhIntent({ amountCentavos, description, metadata = {}, billingName }) {
  if (!Number.isSafeInteger(amountCentavos) || amountCentavos < 100) {
    throw httpError(400, "GCash QR payments need a total of at least ₱1.00.");
  }

  const intent = await paymongoRequest("POST", "/payment_intents", {
    data: {
      attributes: {
        amount: amountCentavos,
        currency: "PHP",
        payment_method_allowed: ["qrph"],
        description: String(description || "").slice(0, 255) || undefined,
        metadata,
      },
    },
  });
  const intentId = intent?.data?.id;
  const clientKey = intent?.data?.attributes?.client_key;
  if (!intentId || !clientKey) throw httpError(502, "PayMongo did not return a payment intent.");

  const billingEmail = String(process.env.PAYMONGO_BILLING_EMAIL || "").trim();
  const methodAttributes = {
    type: "qrph",
    expiry_seconds: qrExpirySeconds(),
  };
  if (billingName || billingEmail) {
    methodAttributes.billing = {
      ...(billingName ? { name: String(billingName).slice(0, 120) } : {}),
      ...(billingEmail ? { email: billingEmail } : {}),
    };
  }
  const method = await paymongoRequest("POST", "/payment_methods", {
    data: { attributes: methodAttributes },
  });
  const methodId = method?.data?.id;
  if (!methodId) throw httpError(502, "PayMongo did not return a QR Ph payment method.");

  const attached = await paymongoRequest("POST", `/payment_intents/${encodeURIComponent(intentId)}/attach`, {
    data: { attributes: { payment_method: methodId, client_key: clientKey } },
  });
  const qrImageDataUri = toQrDataUri(attached?.data?.attributes?.next_action?.code?.image_url);
  if (!qrImageDataUri) throw httpError(502, "PayMongo did not return a QR code.");

  return {
    intentId,
    qrImageDataUri,
    livemode: Boolean(attached?.data?.attributes?.livemode ?? intent?.data?.attributes?.livemode),
  };
}

/**
 * Read a payment intent's real state from PayMongo.
 * Returns { status, amount, currency, livemode, payment: { id, amount, fee, status } | null }.
 */
export async function getPaymentIntent(intentId) {
  const result = await paymongoRequest("GET", `/payment_intents/${encodeURIComponent(intentId)}`);
  return summarizeIntent(result?.data);
}

export function summarizeIntent(intentData) {
  const attributes = intentData?.attributes || {};
  const payments = Array.isArray(attributes.payments) ? attributes.payments : [];
  const paidPayment = payments.find((p) => p?.attributes?.status === "paid") || null;
  return {
    id: intentData?.id || null,
    status: String(attributes.status || ""),
    amount: Number(attributes.amount),
    currency: String(attributes.currency || ""),
    livemode: Boolean(attributes.livemode),
    payment: paidPayment
      ? {
          id: paidPayment.id,
          amount: Number(paidPayment.attributes.amount),
          fee: Number.isFinite(Number(paidPayment.attributes.fee)) ? Number(paidPayment.attributes.fee) : null,
          currency: String(paidPayment.attributes.currency || ""),
          status: paidPayment.attributes.status,
        }
      : null,
  };
}

/**
 * Verify a Paymongo-Signature header ("t=<unix>,te=<test sig>,li=<live sig>") over the raw body.
 * Returns true only when the matching HMAC-SHA256 of "<t>.<rawBody>" equals te or li and the
 * timestamp is fresh.
 */
export function verifyWebhookSignature(rawBody, header, secret, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!secret || !header || !Buffer.isBuffer(rawBody)) return false;
  const parts = {};
  for (const piece of String(header).split(",")) {
    const index = piece.indexOf("=");
    if (index > 0) parts[piece.slice(0, index).trim()] = piece.slice(index + 1).trim();
  }
  const timestamp = Number(parts.t);
  if (!Number.isSafeInteger(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const expected = createHmac("sha256", secret)
    .update(`${parts.t}.`)
    .update(rawBody)
    .digest("hex");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return [parts.te, parts.li].some((candidate) => {
    if (!candidate) return false;
    const candidateBuffer = Buffer.from(candidate, "utf8");
    return candidateBuffer.length === expectedBuffer.length && timingSafeEqual(candidateBuffer, expectedBuffer);
  });
}

/** Find the payment intent id an event is about, whatever resource PayMongo put in it. */
export function extractIntentIdFromEvent(event) {
  const resource = event?.data?.attributes?.data;
  const attributes = resource?.attributes || {};
  if (attributes.payment_intent_id) return String(attributes.payment_intent_id);
  if (attributes.payment_intent?.id) return String(attributes.payment_intent.id);
  if (typeof resource?.id === "string" && resource.id.startsWith("pi_")) return resource.id;
  return null;
}
