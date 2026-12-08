CREATE TABLE pickup_slots (
  venue_id  CHAR(36)     NOT NULL,
  starts_at DATETIME(3)  NOT NULL,
  capacity  INT UNSIGNED NOT NULL,
  reserved  INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (venue_id, starts_at),
  CONSTRAINT chk_pickup_slots_capacity CHECK (reserved <= capacity)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
