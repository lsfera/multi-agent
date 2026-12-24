#!/bin/sh
# Starts Temporal's server with the settings beside this file. The password goes by the environment of this process only:
# the settings can read nothing else.
set -eu
TEMPORAL_PASSWORD=$(cat /settings/temporal-password)
export TEMPORAL_PASSWORD
exec temporal-server --config-file /settings/temporal.yaml start \
  --service frontend --service internal-frontend --service history --service matching --service worker
