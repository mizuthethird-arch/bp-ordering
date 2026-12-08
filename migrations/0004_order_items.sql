CREATE TABLE order_items (
  id          CHAR(36)     NOT NULL,
  order_id    CHAR(36)     NOT NULL,
  variant_id  CHAR(36)     NOT NULL,
  name        VARCHAR(120) NOT NULL,
  price_cents INT UNSIGNED NOT NULL,
  qty         INT UNSIGNED NOT NULL,
  note        VARCHAR(140) NULL,
  station     VARCHAR(20)  NULL,
  sent_at     DATETIME(3)  NULL,
  served_at   DATETIME(3)  NULL,
  voided_at   DATETIME(3)  NULL,
  version     INT UNSIGNED NOT NULL DEFAULT 1,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_order_items_order (order_id),
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
