CREATE TABLE order_events (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id    CHAR(36)     NOT NULL,
  type        VARCHAR(30)  NOT NULL,
  from_status VARCHAR(12)  NULL,
  to_status   VARCHAR(12)  NULL,
  actor_kind  VARCHAR(10)  NOT NULL,
  staff_id    CHAR(36)     NULL,
  staff_name  VARCHAR(80)  NULL,
  device_name VARCHAR(80)  NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_order_events_order (order_id, id),
  CONSTRAINT fk_order_events_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
