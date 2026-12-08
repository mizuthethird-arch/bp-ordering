CREATE TABLE venue_rules (
  venue_id CHAR(36)    NOT NULL,
  rules    JSON        NOT NULL,
  read_at  DATETIME(3) NOT NULL,
  PRIMARY KEY (venue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
