#!/bin/sh
# Holds the shared address of machines of one's own (deploy/hosts/own-machines.yml). The control hosts agree among
# themselves (VRRP, by keepalived) which one has it: one that leads on to where people, events and workers go. When that one
# no longer does, or is lost, another takes the address within a few seconds. It never goes back by itself.
#
# Each move cuts connections, so it has to mend something. The gateway sends people to the API of any machine: one whose
# own API is not ready can keep the address. When the database moves no API is ready for some seconds, and the machines
# notice one after another: the address must not run to the last one, just when everybody tries again.
#
#   SHARED_ADDRESS   the address and its network, 10.0.0.10/24
#   HOST_ADDRESS     this machine's own, on the same network
#   CONTROL_HOSTS    those of all control hosts, this one's too
#   GATEWAY_PORT     where this machine's gateway answers (8080)
#   TEMPORAL_PORT    where this machine leads its workers to Temporal; none when it does not (control-clusters.yml)
#   ADDRESS_ID       1 to 255, another one for each platform on the same network (51)
set -eu
interface=$(ip -o -4 addr show | awk -v own="$HOST_ADDRESS" 'index($4, own "/") == 1 { print $2; exit }')
if [ -z "$interface" ]; then
  echo "address: this machine does not have $HOST_ADDRESS" >&2
  exit 1
fi
peers=$(for host in $CONTROL_HOSTS; do [ "$host" = "$HOST_ADDRESS" ] || echo "    $host"; done)

# Equal priorities: a machine that comes back does not take the address from one that does its work. Not leading on costs
# 50, so any machine that does wins, and when none does, the address stays where it is.
check() { # <name> <command>
  printf 'vrrp_script %s {\n  script "%s"\n  interval 1\n  timeout 4\n  fall 2\n  rise 2\n  weight -50\n}\n' "$1" "$2"
}
leads=people
{
  printf 'global_defs {\n  script_user nobody\n  enable_script_security\n}\n'
  check people "/usr/bin/wget -q -T 3 -O /dev/null http://127.0.0.1:${GATEWAY_PORT:-8080}/-/serves"
  if [ -n "${TEMPORAL_PORT:-}" ]; then
    check workers "/usr/bin/nc -z -w 3 127.0.0.1 $TEMPORAL_PORT"
    leads="people workers"
  fi
  cat <<CONF
vrrp_instance platform {
  state BACKUP
  interface $interface
  virtual_router_id ${ADDRESS_ID:-51}
  priority 100
  advert_int 1
  unicast_src_ip $HOST_ADDRESS
  unicast_peer {
$peers
  }
  virtual_ipaddress {
    $SHARED_ADDRESS
  }
  track_script {
$(for c in $leads; do echo "    $c"; done)
  }
}
CONF
} > /tmp/address.conf
exec keepalived --dont-fork --log-console --use-file /tmp/address.conf \
  --pid /tmp/keepalived.pid --vrrp_pid /tmp/vrrp.pid --checkers_pid /tmp/checkers.pid
