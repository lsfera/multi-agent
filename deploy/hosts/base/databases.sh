#!/bin/sh
# Makes the platform's and Temporal's logins and databases, or gives the logins the passwords of the settings again.
# It runs at every release, before anything that uses them.
set -eu
exec psql --host /var/run/postgresql --username postgres --no-psqlrc --quiet --set ON_ERROR_STOP=1 <<'SQL'
\set platform `cat /settings/platform-password`
\set temporal `cat /settings/temporal-password`
SELECT format('CREATE ROLE %I LOGIN', r) FROM unnest(ARRAY['platform', 'temporal']) r
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) \gexec
ALTER ROLE platform PASSWORD :'platform';
ALTER ROLE temporal PASSWORD :'temporal';
SELECT format('CREATE DATABASE %I OWNER %I', d, o)
  FROM (VALUES ('platform', 'platform'), ('temporal', 'temporal'), ('temporal_visibility', 'temporal')) v(d, o)
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = d) \gexec
-- Neither login may look into the other's.
REVOKE CONNECT ON DATABASE platform, temporal, temporal_visibility FROM PUBLIC;
SQL
