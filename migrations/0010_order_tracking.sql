ALTER TABLE orders
  ADD COLUMN tracking_token_hash CHAR(64)     NULL,
  ADD COLUMN customer_email      VARCHAR(254) NULL,
  ADD COLUMN locale              VARCHAR(2)   NULL;
