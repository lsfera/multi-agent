#!/bin/sh
# The one address of what several machines have copies of (clusters.yml): on every machine, for the containers beside it.
#   5432   the copy of Postgres that writes: Patroni says which
#   7233   any copy of Temporal that answers. Also for the workers on other machines
# When a copy goes, or stops being the one that writes, its connections are cut at once, so that nobody waits for it.
set -eu
postgres="" temporal=""
for h in $CONTROL_HOSTS; do
  postgres="$postgres
  server $h $h:5432 check port 8008 check-ssl verify required ca-file /settings/nodes.pem verifyhost postgres"
  temporal="$temporal
  server $h $h:7243 check"
done
cat >/tmp/haproxy.cfg <<CONF
global
  maxconn 4000
defaults
  mode tcp
  timeout connect 2s
  timeout check 2s
  timeout client 24h
  timeout server 24h
  option clitcpka
  option srvtcpka
  # Down until it has been asked: a copy that only follows would take the first connections, and refuse what they write.
  default-server inter 1s fall 2 rise 1 init-state down on-marked-down shutdown-sessions
listen postgres
  bind :5432
  option httpchk GET /primary
  http-check expect status 200$postgres
listen temporal
  bind :7233
  balance leastconn$temporal
frontend well
  mode http
  timeout client 5s
  bind 127.0.0.1:8080
  monitor-uri /
  monitor fail if { nbsrv(postgres) eq 0 }
CONF
exec haproxy -W -db -f /tmp/haproxy.cfg
