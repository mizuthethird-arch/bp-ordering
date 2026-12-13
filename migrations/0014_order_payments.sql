CREATE TABLE order_payment_facts (
  kind         VARCHAR(10)  NOT NULL,
  fact_id      VARCHAR(64)  NOT NULL,
  order_id     CHAR(36)     NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (kind, fact_id),
  KEY idx_order_payment_facts_order (order_id, kind),
  CONSTRAINT fk_order_payment_facts_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE orders
  ADD COLUMN paid_cents      INT         NOT NULL DEFAULT 0,
  ADD COLUMN refunded_cents  INT         NOT NULL DEFAULT 0,
  ADD COLUMN comped_cents    INT         NOT NULL DEFAULT 0,
  ADD COLUMN payment_status  VARCHAR(10) NOT NULL DEFAULT 'unpaid',
  ADD COLUMN paid_at         DATETIME(3) NULL;
