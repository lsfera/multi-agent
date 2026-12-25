#!/bin/sh
# Makes the platform's and Temporal's logins and databases, or gives the logins the passwords of the settings again.
# It runs at every release, before anything that uses them; with several copies, on the machine whose copy writes.
set -eu
copies=/settings/copies-password            # with several copies only (postgres.sh)
[ -f $copies ] || copies=/dev/null
export copies
exec psql --host /var/run/postgresql --username postgres --no-psqlrc --quiet --set ON_ERROR_STOP=1 <<'SQL'
-- Not after a second copy has it: when the first one is made, or restored, there is none, and the others need these logins.
SET synchronous_commit = local;
\set postgres `cat /settings/postgres-password`
\set copies `cat "$copies"`
\set platform `cat /settings/platform-password`
\set temporal `cat /settings/temporal-password`
SELECT format('CREATE ROLE %I LOGIN', r) FROM unnest(ARRAY['platform', 'temporal']) r
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) \gexec
SELECT :'copies' <> '' AS several \gset
\if :several
  SELECT 'CREATE ROLE copies LOGIN REPLICATION' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'copies') \gexec
  ALTER ROLE copies PASSWORD :'copies';
\endif
ALTER ROLE postgres PASSWORD :'postgres';
ALTER ROLE platform PASSWORD :'platform';
ALTER ROLE temporal PASSWORD :'temporal';
SELECT format('CREATE DATABASE %I OWNER %I', d, o)
  FROM (VALUES ('platform', 'platform'), ('temporal', 'temporal'), ('temporal_visibility', 'temporal')) v(d, o)
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = d) \gexec
-- Neither login may look into the other's.
REVOKE CONNECT ON DATABASE platform, temporal, temporal_visibility FROM PUBLIC;
SQL
