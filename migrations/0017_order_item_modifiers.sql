CREATE TABLE order_item_modifiers (
  id                CHAR(36)     NOT NULL,
  order_item_id     CHAR(36)     NOT NULL,
  modifier_id       CHAR(36)     NOT NULL,
  group_name        VARCHAR(40)  NOT NULL,
  name              VARCHAR(160) NOT NULL,
  price_delta_cents INT UNSIGNED NOT NULL,
  sort              SMALLINT     NOT NULL,
  PRIMARY KEY (id),
  KEY idx_order_item_modifiers_item (order_item_id, sort),
  CONSTRAINT fk_order_item_modifiers_item FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE catalog_variants
  ADD COLUMN modifier_groups JSON       NULL,
  ADD COLUMN sale_hours      JSON       NULL,
  ADD COLUMN is_bundle       TINYINT(1) NOT NULL DEFAULT 0;
