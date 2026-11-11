-- Migration 0009 — orders placed at the bar, at a table, by phone or in the app.
-- Depends on 0001_identity_schema.sql (venue_venues, identity_staff_members). Reversible:
-- see migrations/down/0009_ordering_orders.down.sql. Reviewed before running outside tests.
--
-- Columns for customers, tables, devices and idempotency keys are left out here: their
-- foreign keys arrive with the migrations that create those tables.

CREATE TABLE IF NOT EXISTS ordering_orders (
  id                CHAR(36)     NOT NULL,
  venue_id          CHAR(36)     NOT NULL,
  number            VARCHAR(12)  NOT NULL,
  business_date     DATE         NOT NULL,
  channel           VARCHAR(12)  NOT NULL,
  status            VARCHAR(12)  NOT NULL,
  customer_name     VARCHAR(80)  NULL,
  pickup_at         DATETIME(3)  NULL,
  is_asap           TINYINT(1)   NOT NULL DEFAULT 0,
  notes             TEXT         NULL,
  subtotal_cents    INT          NOT NULL,
  discount_cents    INT          NOT NULL DEFAULT 0,
  total_cents       INT          NOT NULL,
  payment_mode      VARCHAR(10)  NOT NULL DEFAULT 'at_pickup',
  is_demo           TINYINT(1)   NOT NULL DEFAULT 0,
  taken_by          CHAR(36)     NULL,
  placed_at         DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ready_at          DATETIME(3)  NULL,
  collected_at      DATETIME(3)  NULL,
  cancelled_at      DATETIME(3)  NULL,
  cancel_reason     TEXT         NULL,
  cancelled_by      CHAR(36)     NULL,
  created_at        DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at        DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ordering_orders_number (venue_id, business_date, number),
  KEY idx_ordering_orders_status (venue_id, business_date, status),
  KEY idx_ordering_orders_placed (venue_id, placed_at),
  CONSTRAINT fk_ordering_orders_venue FOREIGN KEY (venue_id) REFERENCES venue_venues (id),
  CONSTRAINT fk_ordering_orders_taken_by FOREIGN KEY (taken_by) REFERENCES identity_staff_members (id),
  CONSTRAINT fk_ordering_orders_cancelled_by FOREIGN KEY (cancelled_by) REFERENCES identity_staff_members (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
