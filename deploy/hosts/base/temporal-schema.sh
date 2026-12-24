#!/bin/sh
# Makes Temporal's tables, or brings them to this release's version. Both steps leave alone what is there already.
set -eu
SQL_PASSWORD=$(cat /settings/temporal-password)
export SQL_PASSWORD SQL_PLUGIN=postgres12 SQL_HOST=postgres SQL_PORT=5432 SQL_USER=temporal
schema=/etc/temporal/schema/postgresql/v12
for part in temporal visibility; do
  database=temporal
  [ "$part" = temporal ] || database=temporal_visibility
  temporal-sql-tool --database "$database" setup-schema --version 0.0
  temporal-sql-tool --database "$database" update-schema --schema-dir "$schema/$part/versioned"
done
