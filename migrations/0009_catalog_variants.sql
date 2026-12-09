CREATE TABLE catalog_variants (
  variant_id   CHAR(36)     NOT NULL,
  product_id   CHAR(36)     NOT NULL,
  name         VARCHAR(160) NOT NULL,
  price_cents  INT UNSIGNED NOT NULL,
  is_available TINYINT(1)   NOT NULL,
  read_at      DATETIME(3)  NOT NULL,
  PRIMARY KEY (variant_id),
  KEY idx_catalog_variants_product (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
