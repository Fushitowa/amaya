# GCash Auto-Detect Payments (PayMongo QR Ph) — Implementation Plan

Status: **Planned, not started.** This is for the live store, with real money.

## 1. Problem

Today, GCash is an honor system. The cashier picks GCash, looks at the customer's phone and presses
"Paid ₱X, print receipt". Nothing in the system knows whether the money actually arrived.

Code facts this plan is based on:

- `src/components/StaffCheckoutModal.jsx` (`handleConfirmOrder`) saves the order right away for every method.
- `api/src/routes/orders.js` (`POST /api/orders`) inserts every order with `payment_status = 'Paid'`
  and `paid_at = CURRENT_TIMESTAMP`.
- `orders.payment_status` already supports `'Unpaid'`, and `PATCH /api/orders/:orderNumber/payment`
  already moves an order from unpaid to paid.
- `GET /api/orders/active-queue` (kitchen queue) returns every `Pending` / `Preparing` order, paid or not.
- `api/src/utils/ledgerService.js` (`resolveTenderAccountCode`) posts GCash sales to account
  `1020 GCash Official Wallet`.
- `api/src/services/ordersReversalService.js` (`executeVoidOrder`) can void an order and restore stock.
- `api/src/server.js` applies `express.json()` globally before the routers.

## 2. Goal

The customer scans a QR code made for the **exact order total** with GCash (or Maya or a bank app).
The system detects the payment by itself and only then marks the order **Paid** and sends it to the
kitchen. The cashier can no longer mark a GCash order paid by hand.

## 3. Chosen approach: PayMongo QR Ph (dynamic QR)

GCash has no public API that a small store can call. PayMongo is a licensed PH gateway connected to
GCash through **QR Ph**. Flow, per the PayMongo docs:

1. Create a **Payment Intent** with `payment_method_allowed: ["qrph"]` and the amount in centavos.
2. Create a **Payment Method** with `type: "qrph"` (with billing details).
3. **Attach** it to the intent. The response has `next_action.type = "consume_qr"` and a PNG data URI
   in `next_action.code.image_url`.
4. Show the QR. Each code is single-use, fixed to the amount, minimum ₱1.00. Expiry is configurable
   from 60 to 9000 seconds, and the default is 30 minutes.
5. PayMongo sends the webhook events `payment.paid`, `payment.failed` and `qrph.expired`. The intent
   can also be fetched to check its status.

Docs: https://docs.paymongo.com/docs/payment-acceptance-qr-ph-api ,
https://docs.paymongo.com/docs/payment-acceptance-qr-ph

> Rule: before writing each API call, check it against the current PayMongo API reference.
> Do not guess field names.

## 4. Owner prerequisites (blockers, the owner does these)

- [ ] The owner creates the PayMongo account with the **business's** details and bank account.
- [ ] Business verification (KYC): DTI/SEC, BIR certificate, ID, bank details. This can take days.
- [ ] The owner reviews and accepts the per-transaction fees on PayMongo's pricing page.
- [ ] The owner adds the keys to the hosted API's environment variables (Render/Railway).
      Keys are never committed, never put in the frontend, never sent in chat.
- [ ] The owner registers the webhook URL `https://<api-host>/api/webhooks/paymongo` in the PayMongo
      dashboard and stores the webhook signing secret as an environment variable.

New `api/.env` variables (also added to `.env.example` with no values):

```
PAYMONGO_SECRET_KEY=
PAYMONGO_WEBHOOK_SECRET=
PAYMONGO_QR_EXPIRY_SECONDS=300
GCASH_GATEWAY_ENABLED=false
```

`GCASH_GATEWAY_ENABLED=false` keeps today's manual flow until the owner switches it on.

## 5. Order and payment lifecycle

```
Cashier taps "Show GCash QR"
  -> order saved: order_status Pending, payment_status Unpaid, stock deducted (held)
  -> payment_transactions row: status pending
  -> PayMongo intent + QR created, QR shown
      |-- payment.paid (webhook) or poll sees succeeded
      |     -> order Paid, paid_at set, ledger posted, appears in kitchen queue
      |-- qrph.expired / timeout / Cancel
            -> transaction expired|cancelled
            -> order voided via executeVoidOrder(restoreStock: true)
            -> cashier can retry (new order + new QR)
```

While the order is waiting for payment, the kitchen queue does **not** show it.

## 6. Phase 1: Core payment flow (test mode)

### 6.1 Database: migration `059_payment_transactions.sql`

Add it to `api/src/migrationList.js` as well.

```sql
CREATE TABLE payment_transactions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  provider ENUM('paymongo') NOT NULL DEFAULT 'paymongo',
  provider_intent_id VARCHAR(64) NOT NULL,
  provider_payment_id VARCHAR(64) NULL,
  amount_centavos INT UNSIGNED NOT NULL,
  status ENUM('pending','paid','expired','cancelled','failed') NOT NULL DEFAULT 'pending',
  qr_expires_at DATETIME NOT NULL,
  paid_at DATETIME NULL,
  fee_centavos INT UNSIGNED NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_provider_intent (provider_intent_id),
  UNIQUE KEY uq_provider_payment (provider_payment_id),
  KEY idx_order (order_id),
  KEY idx_status_expiry (status, qr_expires_at)
);

CREATE TABLE payment_webhook_events (
  provider_event_id VARCHAR(64) PRIMARY KEY,
  event_type VARCHAR(64) NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

The column types must match `orders.id` and `users.id`. Check this in `001_initial_schema.sql` before writing the migration.

### 6.2 Backend

**`api/src/services/paymongoClient.js`** (new). This is a thin wrapper using `fetch` with Basic auth from
`PAYMONGO_SECRET_KEY`.
- `createQrPhIntent({ amountCentavos, description, metadata })`: create intent → create method → attach.
  Returns `{ intentId, qrImageDataUri, expiresAt }`.
- `getIntent(intentId)`: returns the status and payment ids.
- It sets a timeout on every call. Errors are mapped to clean `httpError`s, and keys never appear in logs.

**`api/src/routes/payments.js`** (new, mounted at `/api/payments`, `requireAuth` + `requireRole("admin","staff")`):
- `POST /gcash`: same body as `POST /api/orders`.
  1. Runs the existing order validation, stock check and insert, but with `payment_status='Unpaid'` and
     `paid_at=NULL`. The insert logic is moved into a shared service function so it isn't copied.
  2. Calls `createQrPhIntent` and inserts a `payment_transactions` row.
  3. If PayMongo fails, it voids the order (restores stock) and returns a 502 with a clear message.
  4. Returns `{ paymentId, orderNumber, qrImageDataUri, amount, expiresAt }`.
- `GET /:paymentId`: if the row is still `pending`, it calls `getIntent`. If the intent succeeded, it runs
  `markTransactionPaid` and returns `{ status, orderNumber }`. Polling makes it work even if a webhook is late.
- `POST /:paymentId/cancel`: marks the row cancelled and voids the order with its stock restored. It refuses
  if the payment is already paid.

**`api/src/routes/webhooks.js`** (new, mounted at `/api/webhooks/paymongo`, **no auth**):
- Mounted in `server.js` **before** `app.use(defaultJsonParser)`, using `express.raw({ type: "application/json" })`,
  because the signature is computed over the raw body.
- Verifies the `Paymongo-Signature` header with an HMAC-SHA256 check against `PAYMONGO_WEBHOOK_SECRET`,
  using a timing-safe compare and a timestamp tolerance. Follow the exact format in PayMongo's webhook docs.
  If the check fails it returns **401** and changes nothing.
- Idempotency: it inserts the event id into `payment_webhook_events`. If the id is a duplicate, it returns 200
  and does nothing else.
- `payment.paid` → `markTransactionPaid`. `qrph.expired` / `payment.failed` → `expireTransaction`.
- It always returns 2xx quickly once an event is accepted, so PayMongo doesn't retry forever.

**`api/src/services/paymentSettlementService.js`** (new; both the webhook and polling use it):
- `markTransactionPaid(connection, intentId, providerPayload)`: runs in **one DB transaction** with
  `SELECT … FOR UPDATE`:
  - If the row is already paid, it does nothing. This is the idempotency check.
  - It checks that the **amount paid equals `amount_centavos`** and the currency is PHP. If not, it flags the
    row and notifies the admin instead of marking it paid.
  - It sets `orders.payment_status='Paid'` and `paid_at`, then posts the ledger entry the same way the
    current paid-order flow does.
  - It calls `markChanged()` so open staff and kitchen tabs refresh.
- `expireTransaction(...)`: if the row is pending, it sets it to expired and calls `executeVoidOrder`
  (with `restoreStock: true` and reason "GCash QR expired").

**Sweeper**: a small interval in `server.js` (for example every 60 s) finds `pending` rows past
`qr_expires_at + grace`, checks `getIntent` one last time, then expires them. This covers a missed webhook.

**Kitchen queue**: `loadOrders` for `active-queue` leaves out orders that have a `pending` payment transaction.
Unpaid orders from other flows are not affected.

**Manual GCash**: when `GCASH_GATEWAY_ENABLED=true`, `POST /api/orders` with `paymentMethod: "GCash"` is
refused for staff. Admin keeps a logged override (see Phase 2).

### 6.3 Frontend: `src/components/StaffCheckoutModal.jsx`

- When GCash is selected and the gateway is enabled, the main button reads **"Show GCash QR · ₱X"**.
- New **waiting view** inside the modal:
  - A large QR image, the amount, and a countdown to `expiresAt`.
  - Text: "Waiting for payment…".
  - The screen polls `GET /api/payments/:id` every 2–3 s, and stops when it is closed or unmounted.
  - When paid: a ✅ "Payment received", then the screen navigates to `/staff/receipt` with the saved order,
    exactly like today.
  - When expired: "QR expired" with a **New QR** button, which creates a new order and intent.
  - A **Cancel** button calls the cancel endpoint and returns to the order. It needs a confirm step.
- A double-click guard and the existing `clientRequestId` idempotency stay in place.
- Cash and the other methods are unchanged.
- The frontend learns whether the gateway is enabled from the settings endpoint, never from a key.

### 6.4 Phase 1 tests (PayMongo test mode)

- [ ] Paying the test QR → the order flips to Paid automatically, then the receipt is shown and the order appears in the kitchen.
- [ ] The webhook is turned off and polling alone still detects the payment.
- [ ] The QR expires → the order is voided and the stock comes back.
- [ ] Cancel → the order is voided and the stock comes back. Cancelling after paid is refused.
- [ ] A forged webhook (bad signature) → 401, no change.
- [ ] The same `payment.paid` is sent twice → paid once, one ledger entry.
- [ ] A payment amount that doesn't match → not marked paid, and the admin is alerted.
- [ ] An unpaid GCash order is not in `active-queue`.
- [ ] Unit tests for signature verification and `markTransactionPaid`, in `tests/` and `npm test`.

## 7. Phase 2: Real-store requirements

- **Accounting**: GCash-via-PayMongo money is not in the GCash wallet. It sits in the PayMongo balance
  until payout. Add a clearing asset account (for example `1025 PayMongo Clearing`; check the code is free
  in `coaConstants.js`) and a fee expense account. Paid orders debit clearing. Payouts move clearing → `1030`
  Store Bank Account and record the fee as an expense. Update `resolveTenderAccountCode` so gateway
  payments use clearing.
- **Fees**: store `fee_centavos` from the payment payload so reports show net vs gross.
- **Money that needs returning**: the project has a ZERO REFUNDS rule (`tests/cashierSessionsAndVoid.test.js`
  fails if refund logic appears anywhere in `api/src`, `src` or `tests`). Phase 1 therefore flags these
  payments `needs_review` and notifies admins, who handle them in the PayMongo dashboard. Adding refunds
  to the app would need the owner to change that rule first.
- **Fallback when the internet or PayMongo is down**: an admin-only "Manual GCash (verified)" option that
  needs the admin's password (reusing `findAuthorizingUser`) and a reference number, and is written to the
  audit trail.
- **Reconciliation**: an admin page that lists PayMongo transactions vs orders by date and flags mismatches.

## 8. Phase 3: Go live

- [ ] Phases 1 and 2 have been tested in test mode on the hosted deployment (not only localhost).
- [ ] The owner switches to live keys and the live webhook secret, then sets `GCASH_GATEWAY_ENABLED=true`.
- [ ] One small real payment (₱1–₱20) is made with the owner present. It shows in the PayMongo dashboard,
      in the order list, in reports and in the ledger.
- [ ] The owner refunds that test payment and checks the refund flow.
- [ ] Cashiers get a short briefing: Show QR → wait for ✅ → hand over the receipt.
- [ ] Rollback plan: set `GCASH_GATEWAY_ENABLED=false` to go back to the manual flow right away.

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| Webhook missed or late | Polling, plus the sweeper's last check before expiring |
| Fake "paid" request | Signature check; only the server marks orders paid |
| Double processing | Unique event ids and a row lock with a paid check |
| Customer pays after the QR expired | QR Ph codes are single-use and expire at PayMongo; a late success is still caught by `getIntent` and is flagged for refund or manual review |
| Secret key leak | Environment variables only, never logged, never in the frontend |
| Stock held by abandoned QRs | Short expiry (5 min), and the sweeper restores stock |
