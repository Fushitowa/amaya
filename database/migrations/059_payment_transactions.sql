-- 059: GCash auto-detect payments through PayMongo QR Ph.
--
-- A GCash order paid through the gateway is saved Unpaid (stock held) with one payment_transactions
-- row. The row is the only thing that can turn the order Paid: the PayMongo webhook or the staff
-- screen's status poll re-reads the payment intent from PayMongo and, when it succeeded with the
-- exact amount, marks the order Paid (api/src/services/paymentSettlementService.js).
--
-- status:
--   creating     order saved, PayMongo intent not created yet (kept out of the kitchen queue)
--   pending      QR shown, waiting for the customer
--   paid         settled: order is Paid
--   expired      QR ran out unpaid: order voided, stock restored
--   cancelled    cashier cancelled: order voided, stock restored
--   failed       PayMongo could not create the QR: order voided, stock restored
--   needs_review money arrived for an order that was already voided, or the amount did not match;
--                an admin must refund or settle it by hand (admins are notified)
--
-- payment_webhook_events stores each PayMongo event id once, so a retried webhook is a no-op.

CREATE TABLE IF NOT EXISTS payment_transactions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    order_id BIGINT UNSIGNED NOT NULL,
    provider ENUM('paymongo') NOT NULL DEFAULT 'paymongo',
    provider_intent_id VARCHAR(64) NULL,
    provider_payment_id VARCHAR(64) NULL,
    amount_centavos INT UNSIGNED NOT NULL,
    fee_centavos INT UNSIGNED NULL,
    status ENUM('creating', 'pending', 'paid', 'expired', 'cancelled', 'failed', 'needs_review') NOT NULL DEFAULT 'creating',
    livemode BOOLEAN NULL,
    qr_expires_at DATETIME NULL,
    paid_at DATETIME NULL,
    review_reason VARCHAR(255) NULL,
    created_by BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_payment_transactions_intent (provider_intent_id),
    UNIQUE KEY uq_payment_transactions_payment (provider_payment_id),
    KEY idx_payment_transactions_order (order_id),
    KEY idx_payment_transactions_status_expiry (status, qr_expires_at),
    CONSTRAINT fk_payment_transactions_order
        FOREIGN KEY (order_id) REFERENCES orders (id)
        ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS payment_webhook_events (
    provider_event_id VARCHAR(64) NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
