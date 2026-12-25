#!/usr/bin/env bash
# One of the copies of etcd (clusters.yml), where the machines agree which copy of Postgres writes.
#   etcd.sh run      this machine's copy. One that is new joins the others by itself, in the place of any that is no longer
#                    among CONTROL_HOSTS: that is how a machine is replaced
#   etcd.sh begun    says "yes" when this machine has been part of a cluster
#   etcd.sh first    allows this copy to begin a cluster with the others. Only release.sh knows that there is none: a copy
#                    that lost its data and thought so would break the promise that the others rely on
#   etcd.sh tidy     takes out those that are no longer among CONTROL_HOSTS
set -euo pipefail
home=/var/lib/etcd
data=$home/data
me=https://$HOST_ADDRESS:2380
export ETCDCTL_CACERT=/settings/nodes.pem ETCDCTL_CERT=/settings/node.pem ETCDCTL_KEY=/settings/node.key

all() { local h list=""; for h in $CONTROL_HOSTS; do list+=,$h=https://$h:2380; done; echo "${list#,}"; }
others() { local h list=""; for h in $CONTROL_HOSTS; do [ "$h" = "$HOST_ADDRESS" ] || list+=,https://$h:2379; done; echo "${list#,}"; }
ask() { etcdctl --command-timeout 5s "$@"; }
address() { sed -E 's|^https://(.*):2380$|\1|' <<<"$1"; }
is_control_host() { case " $CONTROL_HOSTS " in *" $1 "*) ;; *) return 1 ;; esac; }

start() { # <new|existing> <the cluster's members>
  exec etcd --name "$HOST_ADDRESS" --data-dir "$data" \
    --initial-cluster-state "$1" --initial-cluster "$2" --initial-cluster-token platform \
    --listen-peer-urls https://0.0.0.0:2380 --initial-advertise-peer-urls "$me" \
    --listen-client-urls https://0.0.0.0:2379 --advertise-client-urls "https://$HOST_ADDRESS:2379" \
    --client-cert-auth --trusted-ca-file /settings/nodes.pem --cert-file /settings/node.pem --key-file /settings/node.key \
    --peer-client-cert-auth --peer-trusted-ca-file /settings/nodes.pem \
    --peer-cert-file /settings/node.pem --peer-key-file /settings/node.key \
    --peer-skip-client-san-verification \
    --auto-compaction-mode periodic --auto-compaction-retention 1h --log-level warn
}

join() { # <the members, as etcdctl lists them>: takes this machine's place among them
  local id url members="$HOST_ADDRESS=$me"
  while IFS=, read -r id _ _ url _; do
    url=${url# }
    if [ "$url" = "$me" ] || ! is_control_host "$(address "$url")"; then
      echo "etcd: $url is taken out"
      ask --endpoints "$(others)" member remove "$id" >/dev/null || return 1
    else members+=,$(address "$url")=$url; fi
  done <<<"$1"
  ask --endpoints "$(others)" member add "$HOST_ADDRESS" --peer-urls "$me" >/dev/null || return 1
  echo "etcd: this machine joins $members"
  start existing "$members"
}

run() {
  local list
  # Out of quorum nobody answers, and then what is here is all there is to go by.
  list=$(ask --endpoints "$(others)" member list 2>/dev/null) || list=""
  if [ -d "$data/member" ]; then
    if [ -z "$list" ] || grep -qF " $me," <<<"$list"; then start existing "$(all)"; fi
    echo "etcd: this machine was taken out while it was away"
    rm -rf "$data" "$home/first"
  fi
  [ ! -e "$home/first" ] || start new "$(all)"
  while true; do
    [ -z "$list" ] || join "$list" || true
    echo "etcd: this copy is new, and cannot join the others yet"
    sleep 3
    list=$(ask --endpoints "$(others)" member list 2>/dev/null) || list=""
  done
}

tidy() {
  local id url
  ask --endpoints https://127.0.0.1:2379 member list | while IFS=, read -r id _ _ url _; do
    is_control_host "$(address "${url# }")" || ask --endpoints https://127.0.0.1:2379 member remove "$id"
  done
}

case ${1:-} in
run | tidy) "$1" ;;
begun) [ ! -d "$data/member" ] || echo yes ;;
first) touch "$home/first" ;;
*) echo "usage: etcd.sh run|begun|first|tidy" >&2; exit 2 ;;
esac
