-- Demo knowledge base for the postgres-kb MCP server. Idempotent. Run with psql as the database owner:
--   MCP_KB_PASSWORD=... psql -f seed.sql postgres
-- The SELECT-only role is the real read-only control: the server cannot write whatever its tools say.
\set ON_ERROR_STOP on
\getenv reader_password MCP_KB_PASSWORD

SELECT 'CREATE DATABASE kb' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'kb') \gexec
SELECT 'CREATE ROLE mcp_reader LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_reader') \gexec
ALTER ROLE mcp_reader LOGIN PASSWORD :'reader_password';
ALTER ROLE mcp_reader SET default_transaction_read_only = on;

\connect kb
CREATE TABLE IF NOT EXISTS articles (
  article_id text PRIMARY KEY,
  title      text NOT NULL,
  body       text NOT NULL
);
INSERT INTO articles (article_id, title, body) VALUES
  ('KB-1', 'Billing FAQ', 'Duplicate charge on an invoice: how billing handles a refund.'),
  ('KB-2', 'Reset your password', 'Account login problems and password reset.'),
  ('KB-3', 'Export your data', 'How to export data from the settings page.'),
  ('KB-4', 'Reporting a security problem', 'Suspicious sign-in, leaked key or other security issue.')
ON CONFLICT (article_id) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body;

GRANT CONNECT ON DATABASE kb TO mcp_reader;
GRANT USAGE ON SCHEMA public TO mcp_reader;
GRANT SELECT ON articles TO mcp_reader;
