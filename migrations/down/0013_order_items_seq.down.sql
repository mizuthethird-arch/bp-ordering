ALTER TABLE order_items
  DROP INDEX uq_order_items_seq,
  DROP COLUMN seq;
