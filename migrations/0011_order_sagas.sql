CREATE TABLE order_sagas (
  order_id       CHAR(36)     NOT NULL,
  step           VARCHAR(20)  NOT NULL,
  status         VARCHAR(10)  NOT NULL,
  attempts       INT UNSIGNED NOT NULL DEFAULT 0,
  stock_reserved TINYINT(1)   NOT NULL DEFAULT 0,
  deadline_at    DATETIME(3)  NOT NULL,
  created_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (order_id),
  KEY idx_order_sagas_open (status, deadline_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
