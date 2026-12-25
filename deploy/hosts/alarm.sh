#!/bin/sh
# Tells people when the nightly copies of the database stop: at the address that machine.env gives as ALERT_URL
# (docs/hosts.md), when the newest is older than a day and an hour, again each day while that lasts, and when there is a new
# one. It also says that it began, so that a wrong address is found on the first day and not on the bad one.
#
# It runs apart from what makes the copies (base.yml): that reads the whole database and has no network. This has one, and
# all it sees is the name and the age of the newest copy.
set -u
newest=/var/tmp/newest
trap 'exit 0' TERM INT
if [ ! -s /settings/address ]; then
  echo "nobody is told when the nightly copies stop: machine.env has no ALERT_URL"
  sleep infinity & wait $!
fi

tell() { # Slack, Mattermost and Google Chat take a message like this one
  printf '{"text":"%s: %s"}' "$MACHINE" "$1" |
    curl --silent --show-error --fail --max-time 10 --output /dev/null --config /settings/address \
      --header 'content-type: application/json' --data-binary @-
}

said=""
while true; do
  made=$(sed -n 's/^\([0-9-]*\)T\([0-9][0-9]\)\([0-9][0-9]\).*/\1 \2:\3 UTC/p' $newest 2>/dev/null)
  if [ -z "$made" ]; then
    now=none text="there is no copy of the platform's database"
  else
    hours=$((($(date +%s) - $(stat -c %Y $newest)) / 3600))
    if [ $hours -ge 25 ]; then
      now=old$((hours / 24)) text="the platform's database was last copied $hours hours ago ($made)"
    elif [ -z "$said" ]; then
      now=good text="the nightly copies of the platform's database are watched from now on. The newest is of $made"
    else
      now=good text="the platform's database is copied again ($made)"
    fi
  fi
  case $now in good) ;; *) text="$text. On the machine, docker logs platform-base-backup-1 says why" ;; esac
  next=30
  if [ "$now" != "$said" ]; then
    if tell "$text."; then said=$now; echo "$(date -u +%FT%TZ) told: $text"
    else next=300; echo "$(date -u +%FT%TZ) NOT told, ALERT_URL did not take it: $text"; fi
  fi
  sleep $next & wait $!
done
