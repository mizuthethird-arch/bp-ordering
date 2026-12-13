ALTER TABLE orders
  DROP COLUMN paid_at,
  DROP COLUMN payment_status,
  DROP COLUMN comped_cents,
  DROP COLUMN refunded_cents,
  DROP COLUMN paid_cents;

DROP TABLE order_payment_facts;
