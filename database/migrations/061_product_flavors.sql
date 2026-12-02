-- Migration 061: Flavor option for menu products.
-- * product_flavors lists the flavors a product can be ordered in (e.g. Fruity Milk: Strawberry, Mango).
--   A flavor has no price and no inventory link: every flavor shares the size's price and recipe.
-- * order_items.flavor_label keeps the flavor that was ordered as plain text (like size_label),
--   so old orders stay readable after the menu is edited.

CREATE TABLE IF NOT EXISTS product_flavors (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    product_id BIGINT UNSIGNED NOT NULL,
    label VARCHAR(80) NOT NULL,
    display_order INT NOT NULL DEFAULT 0,
    PRIMARY KEY (id),
    UNIQUE KEY uq_product_flavors_label (product_id, label),
    CONSTRAINT fk_product_flavors_product
        FOREIGN KEY (product_id) REFERENCES menu_products (id)
        ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SET @sql_061 = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'order_items' AND column_name = 'flavor_label') = 0,
  'ALTER TABLE order_items ADD COLUMN flavor_label VARCHAR(80) NULL AFTER size_label',
  'SELECT 1'
);
PREPARE stmt_061 FROM @sql_061; EXECUTE stmt_061; DEALLOCATE PREPARE stmt_061;
