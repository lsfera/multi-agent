-- Invented shop data for the `shop` data source. Idempotent. Run with psql as the database owner:
--   SHOP_STAFF_PASSWORD=... SHOP_BILLING_PASSWORD=... psql -f seed.sql postgres
-- Two logins: shop_staff (the shared one) and shop_billing, which may also see refunds. Neither can read the tables:
-- only the views in schema `agent`, which is what the database, not the platform, lets each of them see.
\set ON_ERROR_STOP on
\getenv staff_password SHOP_STAFF_PASSWORD
\getenv billing_password SHOP_BILLING_PASSWORD

SELECT 'CREATE DATABASE shop' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'shop') \gexec
SELECT 'CREATE ROLE shop_staff LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'shop_staff') \gexec
SELECT 'CREATE ROLE shop_billing LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'shop_billing') \gexec
ALTER ROLE shop_staff LOGIN PASSWORD :'staff_password';
ALTER ROLE shop_billing LOGIN PASSWORD :'billing_password';
ALTER ROLE shop_staff SET default_transaction_read_only = on;
ALTER ROLE shop_billing SET default_transaction_read_only = on;

\connect shop
CREATE TABLE IF NOT EXISTS customers (
  customer_id text PRIMARY KEY, name text NOT NULL, email text NOT NULL, plan text NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  order_id text PRIMARY KEY, customer_id text NOT NULL REFERENCES customers, ordered_on date NOT NULL,
  item text NOT NULL, amount numeric(10, 2) NOT NULL, status text NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  ticket_id text PRIMARY KEY, customer_id text NOT NULL REFERENCES customers, subject text NOT NULL,
  body text NOT NULL, status text NOT NULL
);
CREATE TABLE IF NOT EXISTS refunds (
  refund_id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders, refunded_on date NOT NULL,
  amount numeric(10, 2) NOT NULL, reason text NOT NULL
);

INSERT INTO customers VALUES
  ('C-1', 'Ada Rossi', 'ada.rossi@example.com', 'enterprise'),
  ('C-2', 'Ben Okafor', 'ben.okafor@example.com', 'team'),
  ('C-3', 'Chen Wei', 'chen.wei@example.com', 'free')
ON CONFLICT DO NOTHING;
INSERT INTO orders VALUES
  ('O-100', 'C-1', '2026-11-03', 'Annual licence, 25 seats', 4800.00, 'paid'),
  ('O-101', 'C-1', '2026-11-03', 'Annual licence, 25 seats', 4800.00, 'refunded'),
  ('O-102', 'C-1', '2026-12-01', 'Priority support add-on', 600.00, 'paid'),
  ('O-200', 'C-2', '2026-10-15', 'Monthly plan', 90.00, 'paid'),
  ('O-201', 'C-2', '2026-11-15', 'Monthly plan', 90.00, 'payment_failed')
ON CONFLICT DO NOTHING;
INSERT INTO tickets VALUES
  ('T-1', 'C-1', 'Charged twice for the annual licence', 'Two identical invoices on 3 November. Please refund one.', 'closed'),
  ('T-2', 'C-1', 'Cannot add a 26th user', 'The invite button is greyed out since yesterday.', 'open'),
  ('T-3', 'C-2', 'Card declined', 'The November payment failed although the card is valid.', 'open')
ON CONFLICT DO NOTHING;
INSERT INTO refunds VALUES
  ('R-1', 'O-101', '2026-11-05', 4800.00, 'Duplicate charge')
ON CONFLICT DO NOTHING;

CREATE SCHEMA IF NOT EXISTS agent;
CREATE OR REPLACE VIEW agent.customers AS SELECT customer_id, name, email, plan FROM public.customers;
CREATE OR REPLACE VIEW agent.orders AS
  SELECT order_id, customer_id, ordered_on, item, amount, status FROM public.orders;
CREATE OR REPLACE VIEW agent.tickets AS
  SELECT ticket_id, customer_id, subject, body, status FROM public.tickets;
CREATE OR REPLACE VIEW agent.refunds AS
  SELECT r.refund_id, r.order_id, o.customer_id, r.refunded_on, r.amount, r.reason
  FROM public.refunds r JOIN public.orders o USING (order_id);

REVOKE ALL ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO shop_staff, shop_billing;
GRANT USAGE ON SCHEMA agent TO shop_staff, shop_billing;
GRANT SELECT ON agent.customers, agent.orders, agent.tickets TO shop_staff, shop_billing;
GRANT SELECT ON agent.refunds TO shop_billing;
