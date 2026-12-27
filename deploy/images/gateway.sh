#!/bin/sh
# The gateway's routes, written when it starts. The nginx image runs what is in /docker-entrypoint.d before nginx.
#
#   8080   people and other systems: the console, its API and sign-in, the user manual, webhooks, A2A
#   8081   the platform's own programs: workers and the installer. Not for the public: a firewall keeps it to their hosts
#
#   OWN_API, OWN_HOOKS   this machine's own API and hook port (api:8787, api:8788)
#   CONTROL_HOSTS        none: everything goes to this machine's own, and the balancer in front of the machines balances.
#                        The addresses of all control hosts: this gateway balances over them (own-machines.yml).
#
# With /settings/tls.crt and /settings/tls.key it also takes HTTPS, on 8443 (people) and 8444 (programs).
set -eu
own_api=${OWN_API:-api:8787}
own_hooks=${OWN_HOOKS:-api:8788}
hosts=${CONTROL_HOSTS:-}

case "$own_api$own_hooks$hosts" in
  *[!A-Za-z0-9.:\ _-]*) echo "gateway: an address holds a character that no address has" >&2; exit 1 ;;
esac

# `resolve`: a container that was replaced has another address under the same name. One that does not answer is left out
# for 5 s. nginx never leaves out the only one there is.
servers() { for s in "$@"; do echo "  server $s resolve max_fails=1 fail_timeout=5s;"; done; }
on_port() { for h in $hosts; do echo "$h:$1"; done; }
upstream() {
  name=$1; shift
  printf 'upstream %s {\n  zone %s 64k;\n  least_conn;\n%s\n}\n' "$name" "$name" "$(servers "$@")"
}

tls() {
  [ ! -f /settings/tls.crt ] ||
    echo "listen $1 ssl; http2 on; ssl_certificate /settings/tls.crt; ssl_certificate_key /settings/tls.key;"
}

{
  echo "resolver $(awk '$1 == "nameserver" { print ($2 ~ /:/) ? "[" $2 "]" : $2 }' /etc/resolv.conf | tr '\n' ' ') valid=2s;"
  upstream own_api "$own_api"
  upstream own_hooks "$own_hooks"
  # shellcheck disable=SC2046
  upstream api $(if [ -n "$hosts" ]; then on_port 8787; else echo "$own_api"; fi)
  # shellcheck disable=SC2046
  upstream hooks $(if [ -n "$hosts" ]; then on_port 8788; else echo "$own_hooks"; fi)
  # The same once more, for the live updates only: an API that stops says "not now" to those, and another one takes them.
  # shellcheck disable=SC2046
  upstream events $(if [ -n "$hosts" ]; then on_port 8787; else echo "$own_api"; fi)
  # And for /-/serves only: one that failed people is left out above, and here it still answers.
  # shellcheck disable=SC2046
  upstream any_api $(if [ -n "$hosts" ]; then on_port 8787; else echo "$own_api"; fi)
  # shellcheck disable=SC2046
  upstream any_hooks $(if [ -n "$hosts" ]; then on_port 8788; else echo "$own_hooks"; fi)
  cat <<CONF
server_tokens off;
client_max_body_size 2m;   # more than the API takes from a person or a sender of events
# What the backends see: the address the caller used.
proxy_set_header Host \$http_host;
proxy_set_header X-Forwarded-For \$remote_addr;
proxy_set_header X-Forwarded-Proto \$scheme;
# Another machine is asked when one does not answer. A POST that was sent is not sent again: what it asks may have been done.
# An API that answers "not now" (503) has no database or no Temporal, which the machines have in common, so its answer
# goes back to whoever asked. Trying them all would leave each one out for 5 s, also after the database is there again.
proxy_connect_timeout 1s;
proxy_next_upstream error timeout http_502 http_504;
proxy_next_upstream_tries 3;

server {
  listen 8080;
  $(tls 8443)

  # Whether this machine may be sent people and events: its own API and its own hook port are ready. Never another's.
  location = /readyz {
    access_log off;
    auth_request /-/hooks-ready;
    proxy_pass http://own_api/readyz;
    proxy_read_timeout 3s;
  }
  location = /-/hooks-ready {
    internal;
    proxy_pass http://own_hooks/readyz;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_read_timeout 3s;
  }
  # Whether this gateway has an API and a hook port to send people and events to, on any machine: what the shared address
  # stays for (address.sh). Not whether those are ready: without a database none is, and no other gateway does better.
  location = /-/serves {
    access_log off;
    auth_request /-/hooks-serve;
    proxy_pass http://any_api/livez;
    proxy_read_timeout 1s;
  }
  location = /-/hooks-serve {
    internal;
    proxy_pass http://any_hooks/livez;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_read_timeout 1s;
  }
  location = /livez {
    default_type application/json;
    return 200 '{"ok":true}';
  }

  location ^~ /api/events {   # ^~: the prefix wins over the regex below, or this stream would be buffered and cut
    proxy_pass http://events;
    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;          # server-sent events
    proxy_read_timeout 1h;
  }
  location ~ ^/(api|auth)/ {
    proxy_pass http://api;
  }
  location ~ ^/(hooks|a2a)/ {
    proxy_pass http://hooks;
  }
  # The user manual, beside the console: without it only its own pages are missing.
  location ^~ /manual/ {
    set \$manual http://manual:8080;
    proxy_pass \$manual;
  }
  location = /manual {
    absolute_redirect off;   # this port is not the caller's
    return 301 /manual/;
  }
  location / {
    set \$console http://console:8080;   # a variable: looked up again when the container was replaced
    proxy_pass \$console;
  }
}

server {
  listen 8081;
  $(tls 8444)
  client_max_body_size 17m;   # a step's record holds its prompts and results: the API takes 16 MiB
  location ~ ^/(internal|installer)/ {
    proxy_pass http://api;
  }
  location / {
    return 404;
  }
}
CONF
} > /tmp/gateway.conf
