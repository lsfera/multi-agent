#!/usr/bin/env bash
# Checks the running dev stack (deploy/compose/stack.yml) from inside its network, so it works wherever Docker does,
# including a devcontainer whose published ports the shell cannot reach:
#   docker compose -f deploy/compose/stack.yml up --build --wait -d && deploy/compose/stack-smoke.sh
set -euo pipefail
stack=(docker compose -f "$(dirname "$0")/stack.yml")
failed=0

# status of GET (or POST with a body) <path> on the gateway
status() {
  local method=$1 path=$2 out
  if [ "$method" = POST ]; then
    out=$("${stack[@]}" exec -T gateway wget -S -O- --post-data='{}' "http://127.0.0.1:8080$path" 2>&1 || true)
  else
    out=$("${stack[@]}" exec -T gateway wget -S -O- "http://127.0.0.1:8080$path" 2>&1 || true)
  fi
  echo "$out" | grep -oE 'HTTP/1\.[01] [0-9]{3}' | tail -1 | grep -oE '[0-9]{3}$' || echo 000
}
expect() { # method path wanted
  local got
  got=$(status "$1" "$2")
  if [ "$got" = "$3" ]; then echo "ok   $1 $2 -> $got"; else echo "FAIL $1 $2 -> $got (wanted $3)"; failed=1; fi
}

expect GET /                        200   # the console, through the gateway
expect GET "/callback?code=x"       200   # where the identity provider sends a person back to: the console again
expect GET /no-such-page            404
expect GET /manual                  200   # the user manual: sent on to its first page
expect GET /manual/approving        200   # a chapter
expect GET /manual/search.json      200   # what its search reads
expect GET /manual/no-such-chapter  404
expect GET /manual/llms.txt         200   # what there is of it, for programs
expect GET /manual/AGENTS.md        200
# A chapter as Markdown for whoever asks for that, and as a page for everyone else; the page says where its Markdown is.
manual() { # accept path, and what the answer's head must have, or its text (-q: no head, and nothing else between)
  local out
  if [ "${4:-}" = text ]; then
    out=$("${stack[@]}" exec -T gateway wget -q -O- --header "Accept: $1" "http://127.0.0.1:8080$2" 2>/dev/null || true)
  else
    out=$("${stack[@]}" exec -T gateway wget -S -O /dev/null --header "Accept: $1" "http://127.0.0.1:8080$2" 2>&1 || true)
  fi
  if grep -qiE "$3" <<<"$out"; then echo "ok   $2 as $1: $3"; else echo "FAIL $2 as $1 has no $3"; failed=1; fi
}
manual text/markdown /manual/approving    "content-type: text/markdown; charset=utf-8"
manual text/markdown /manual/approving    "^# Approving" text
manual "*/*"         /manual/approving.md "^# Approving" text
manual text/markdown /manual/             "^# User manual" text
manual text/markdown /manual/manual.css   "content-type: text/css"
manual "text/html, text/markdown;q=0.5" /manual/approving "content-type: text/html"
manual text/html     /manual/approving    "link: </manual/approving.md>; rel=\"alternate\""
manual text/html     /manual/             "link: </manual/index.md>"
manual text/html     /manual/             "vary: accept"
expect GET /auth/config             200   # the API, through the gateway
expect GET /api/me                  401   # the API refuses without sign-in
expect GET /api/events              401   # the stream route is the API's too
expect GET /readyz                  200   # what a balancer asks: the API and the hook port are ready
expect POST /hooks/none             404   # the hook port answers (no such job)
expect GET /a2a/none/.well-known/agent-card.json 401   # A2A is on the hook port and refuses without a token

# what each process says about itself, on its own port
probe() { # service port path
  "${stack[@]}" exec -T "$1" node -e "fetch('http://127.0.0.1:$2$3').then(r=>r.text().then(t=>{console.log(r.status,t);process.exit(r.ok?0:1)}),()=>process.exit(1))"
}
for check in "api 8787 /livez" "api 8787 /readyz" "api 8788 /readyz" "worker 8090 /livez" "worker 8090 /readyz"; do
  # shellcheck disable=SC2086
  if out=$(probe $check); then echo "ok   $check -> $out"; else echo "FAIL $check -> ${out:-no answer}"; failed=1; fi
done

# Signed in through the gateway (dev sign-in): the API answers, and the live-update stream starts at once with the
# right type (a buffering gateway would hold the first bytes back).
if out=$("${stack[@]}" exec -T worker node -e "
const base = 'http://gateway:8080'
const login = await fetch(base + '/auth/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'alice' }) })
const { token } = await login.json()
const headers = { authorization: 'Bearer ' + token }
const me = await fetch(base + '/api/me', { headers })
const started = Date.now()
const ac = new AbortController()
const stream = await fetch(base + '/api/events', { headers, signal: ac.signal })
const took = Date.now() - started
ac.abort()
const type = stream.headers.get('content-type') ?? ''
const ok = me.status === 200 && stream.status === 200 && type.startsWith('text/event-stream') && took < 2000
console.log('me', me.status, 'events', stream.status, type, took + 'ms')
process.exit(ok ? 0 : 1)
" --input-type=module 2>&1); then echo "ok   signed in: $out"; else echo "FAIL signed in: $out"; failed=1; fi

# What is in git for one tenant (tenants/acme) is there, and for that tenant only.
if out=$("${stack[@]}" exec -T worker node -e "
const base = 'http://gateway:8080'
const jobsOf = async (userId) => {
  const login = await fetch(base + '/auth/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId }) })
  const { token } = await login.json()
  const jobs = await (await fetch(base + '/api/jobs', { headers: { authorization: 'Bearer ' + token } })).json()
  return jobs.map((j) => j.id)
}
const acme = await jobsOf('mia'), globex = await jobsOf('zed')
console.log('acme has', acme.length, 'jobs, globex', globex.length)
process.exit(acme.includes('holidays-italy') && globex.length === 0 ? 0 : 1)
" --input-type=module 2>&1); then echo "ok   content by tenant: $out"; else echo "FAIL content by tenant: $out"; failed=1; fi

# The worker read the content volume: it has agents (the API could not have started without its scopes file).
if out=$(probe worker 8090 /readyz) && grep -qE '"registered":[1-9]' <<<"$out"; then echo "ok   worker serves agents from /content"; else echo "FAIL worker serves no agents: $out"; failed=1; fi
exit $failed
