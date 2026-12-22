ALTER TABLE catalog_variants
  DROP COLUMN is_bundle,
  DROP COLUMN sale_hours,
  DROP COLUMN modifier_groups;

DROP TABLE order_item_modifiers;
