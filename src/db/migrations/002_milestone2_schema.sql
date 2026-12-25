-- Tomato Live — Milestone 2 Schema
-- Adds 'accepted' order status, orders.payment_status for atomic state checks,
-- and the transactional dispatch_outbox table.

ALTER TYPE order_status ADD VALUE IF NOT EXISTS 'accepted';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_status payment_status NOT NULL DEFAULT 'pending';

CREATE INDEX IF NOT EXISTS idx_orders_payment_status ON orders(payment_status);

CREATE TABLE IF NOT EXISTS dispatch_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL DEFAULT 'order.ready',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'dispatched', 'failed')),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  CONSTRAINT uq_dispatch_outbox_order_event UNIQUE (order_id, event_type)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_outbox_pending
  ON dispatch_outbox(status, available_at)
  WHERE status = 'pending';
