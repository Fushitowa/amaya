-- Public storefront pickup requests are kept separate from paid POS orders.
-- They do not create journal entries or consume inventory; staff confirm availability
-- and ring the sale through the normal cashier checkout when payment is taken.
CREATE TABLE IF NOT EXISTS customer_order_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  request_number VARCHAR(24) NOT NULL,
  client_request_id VARCHAR(96) NOT NULL,
  request_fingerprint CHAR(64) NOT NULL,
  customer_name VARCHAR(120) NOT NULL,
  customer_phone_encrypted TEXT NOT NULL,
  order_type VARCHAR(20) NOT NULL DEFAULT 'Counter',
  items_json JSON NOT NULL,
  subtotal DECIMAL(12,2) NOT NULL,
  notes VARCHAR(500) NULL,
  status ENUM('pending', 'confirmed', 'declined') NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  reviewed_at TIMESTAMP NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  review_note VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_customer_order_requests_number (request_number),
  UNIQUE KEY uq_customer_order_requests_client_id (client_request_id),
  KEY ix_customer_order_requests_status_created (status, created_at),
  CONSTRAINT fk_customer_order_requests_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT chk_customer_order_requests_subtotal CHECK (subtotal >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
