-- Apply once after 004-report-indexes.sql, before deploying Midtrans checkout.
BEGIN;
CREATE TABLE midtrans_attempts (
  order_id text PRIMARY KEY,
  reservation text NOT NULL REFERENCES invoices(reservation),
  amount integer NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'IDR' CHECK (currency = 'IDR'),
  is_production boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('creating','unknown','pending','paid','failed')),
  provider_status text,
  transaction_id text,
  redirect_url text,
  created bigint NOT NULL,
  updated bigint NOT NULL,
  creation_started bigint NOT NULL,
  expires bigint NOT NULL CHECK (expires > created),
  closed bigint,
  CHECK ((status IN ('paid','failed')) = (closed IS NOT NULL))
);
CREATE UNIQUE INDEX midtrans_one_open_attempt ON midtrans_attempts(reservation) WHERE closed IS NULL;
CREATE INDEX midtrans_attempt_history ON midtrans_attempts(reservation,created DESC);
-- Snap can issue several failed transaction IDs for one order before success.
CREATE TABLE midtrans_transactions (
  transaction_id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES midtrans_attempts(order_id),
  created bigint NOT NULL
);
ALTER TABLE payments DROP CONSTRAINT payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN ('CASH','TRANSFER','OTHER','MIDTRANS'));
ALTER TABLE payments ALTER COLUMN actor DROP NOT NULL;
ALTER TABLE payments ADD COLUMN midtrans_order_id text UNIQUE REFERENCES midtrans_attempts(order_id);
ALTER TABLE payments ADD CONSTRAINT payments_actor_source_check CHECK (
  (method = 'MIDTRANS' AND actor IS NULL AND midtrans_order_id IS NOT NULL) OR
  (method <> 'MIDTRANS' AND actor IS NOT NULL AND midtrans_order_id IS NULL)
);
ALTER TABLE salon_events ALTER COLUMN actor DROP NOT NULL;
COMMIT;
