CREATE TABLE order_counters (
  venue_id      CHAR(36)     NOT NULL,
  business_date DATE         NOT NULL,
  last_number   INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (venue_id, business_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
