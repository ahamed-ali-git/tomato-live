-- Tomato Live — Milestone 3 Schema
-- Enforces at most ONE active pending offer per order at the database level,
-- indexes overdue pending offers for crash recovery, and tracks dispatch attempts.

DROP INDEX IF EXISTS idx_offers_unique_pending;

CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_single_pending_per_order
  ON offers(order_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_offers_pending_expires
  ON offers(expires_at)
  WHERE status = 'pending';

ALTER TABLE offers
  ADD COLUMN IF NOT EXISTS dispatch_attempt INT NOT NULL DEFAULT 1 CHECK (dispatch_attempt > 0);

CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned
  ON orders(status, created_at)
  WHERE status = 'ready' AND assigned_rider_id IS NULL;
