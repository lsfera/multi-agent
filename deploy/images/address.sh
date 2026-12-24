#!/bin/sh
# Holds the shared address of machines of one's own (deploy/hosts/own-machines.yml). The control hosts agree among
# themselves (VRRP, by keepalived) which one has it: one that is ready. When that one stops being ready, or is lost,
# another takes the address within a few seconds. It never goes back by itself, as each move cuts connections.
#
#   SHARED_ADDRESS   the address and its network, 10.0.0.10/24
#   HOST_ADDRESS     this machine's own, on the same network
#   CONTROL_HOSTS    those of all control hosts, this one's too
#   GATEWAY_PORT     where this machine's gateway answers (8080)
#   ADDRESS_ID       1 to 255, another one for each platform on the same network (51)
set -eu
interface=$(ip -o -4 addr show | awk -v own="$HOST_ADDRESS" 'index($4, own "/") == 1 { print $2; exit }')
if [ -z "$interface" ]; then
  echo "address: this machine does not have $HOST_ADDRESS" >&2
  exit 1
fi
peers=$(for host in $CONTROL_HOSTS; do [ "$host" = "$HOST_ADDRESS" ] || echo "    $host"; done)

# Equal priorities: a machine that comes back does not take the address from one that is ready. Not ready costs 50, so
# any ready machine wins, and when none is, the address stays where it is and people get an answer that says so.
cat > /tmp/address.conf <<CONF
global_defs {
  script_user nobody
  enable_script_security
}
vrrp_script ready {
  script "/usr/bin/wget -q -T 3 -O /dev/null http://127.0.0.1:${GATEWAY_PORT:-8080}/readyz"
  interval 1
  timeout 4
  fall 2
  rise 2
  weight -50
}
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
    ready
  }
}
CONF
exec keepalived --dont-fork --log-console --use-file /tmp/address.conf \
  --pid /tmp/keepalived.pid --vrrp_pid /tmp/vrrp.pid --checkers_pid /tmp/checkers.pid
