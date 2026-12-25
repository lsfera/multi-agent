#!/usr/bin/env bash
# One of the copies of the database (clusters.yml). Patroni runs Postgres here: it agrees with the other machines, through
# etcd, which copy writes; it makes this one from that one when there is none; and it stops this one from writing as soon as
# it cannot be sure to be the one.
set -euo pipefail
umask 077
hosts=""
for h in $CONTROL_HOSTS; do hosts+="\"$h:2379\", "; done
node="certfile: /settings/node.pem, keyfile: /settings/node.key"
known="sslmode: verify-full, sslrootcert: /settings/nodes.pem"

cat >/tmp/patroni.yml <<CONF
scope: platform
name: "$HOST_ADDRESS"
restapi:
  listen: "0.0.0.0:8008"
  connect_address: "$HOST_ADDRESS:8008"
  certfile: /settings/node.pem
  keyfile: /settings/node.key
  cafile: /settings/nodes.pem
  verify_client: optional        # anyone may ask how this copy is; only another machine may change something
ctl: { cacert: /settings/nodes.pem, $node }
etcd3:
  hosts: [${hosts%, }]
  protocol: https
  cacert: /settings/nodes.pem
  cert: /settings/node.pem
  key: /settings/node.key
bootstrap:                       # read when the cluster begins, and never again
  dcs:
    ttl: 20                      # for how long the copy that writes may be silent before another is chosen
    loop_wait: 5
    retry_timeout: 7             # for how long etcd may be away before this copy stops writing: longer than its elections
    # A write is confirmed once any second copy has it on disk. Without one it waits (strict), so that nothing confirmed is lost,
    # and a copy that was replaced without knowing it can confirm nothing.
    synchronous_mode: quorum
    synchronous_mode_strict: true
    postgresql:
      use_pg_rewind: true
      parameters:
        max_connections: 400     # from each machine some 50 for a Temporal under load (measured), and 22 for two copies of the API
  initdb: [{ encoding: UTF8 }, data-checksums]
postgresql:
  listen: "*:5432"
  connect_address: "$HOST_ADDRESS:5432"
  data_dir: /var/lib/postgresql/data/pg
  bin_dir: /usr/lib/postgresql/16/bin
  pgpass: /tmp/pgpass
  use_unix_socket: true
  basebackup: [{ checkpoint: fast }]   # for a new copy: else it first waits for minutes
  parameters:
    unix_socket_directories: /var/run/postgresql
    ssl: "on"
    ssl_cert_file: /settings/node.pem
    ssl_key_file: /settings/node.key
  pg_hba:
    # Who has the socket: the containers that make the logins and the copies.
    - local all all trust
    - local replication all trust
    - hostssl replication copies all scram-sha-256
    - hostssl all all all scram-sha-256
  authentication:
    superuser: { username: postgres, password: "$(cat /settings/postgres-password)", $known }
    replication: { username: copies, password: "$(cat /settings/copies-password)", $known }
CONF
# No server runs on these volumes but this container's, and it has not started yet. A killed one left files that name it by a
# number, and here that is another process, or a thread of Patroni. Postgres, or Patroni, would take that for the server at work,
# and this copy would never start.
rm -f /var/run/postgresql/.s.PGSQL.5432 /var/run/postgresql/.s.PGSQL.5432.lock /var/lib/postgresql/data/pg/postmaster.pid
exec patroni /tmp/patroni.yml
