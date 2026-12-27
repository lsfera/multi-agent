# Access to Temporal: setting it up

For whoever runs the platform. Each tenant's runs are in a Temporal namespace of their own, and Temporal lets a caller
into the namespaces its credential names: a tenant's worker into that tenant's, the control API into every tenant's.
Why it is built so is in [temporal-access-plan.md](temporal-access-plan.md). Development and the demos need none of this.

With sign-in through OIDC the control API does not start until all of it is there. An installation on
[one machine](hosts.md#one-machine) makes all of it by itself; the rest of this page is for a Temporal of your own.

## What each process is given

The same settings on the control API and on every worker, except for the credential.

| Setting | Value |
| --- | --- |
| `TEMPORAL_ADDRESS` | the server, by name: over TLS an IP address is refused |
| `TEMPORAL_NAMESPACE` | a pattern with `{tenant}` in it, `agents-{tenant}`: acme's runs are then in `agents-acme` |
| `TEMPORAL_TLS_CA` | the file (PEM) of the authority that signed the server's certificate, when it is a private one |
| `TEMPORAL_TLS` | not needed: TLS goes with a credential. `off` sends the credential in the clear, for a server on the same machine |
| `TEMPORAL_CHECK_SECONDS` | how often a replaced credential is looked for, 30 when not set |
| the secret `temporal` | the credential, from the process's [secret store](config-scopes.md#providers) |

**Each process has its own secret `temporal`.** With `SECRETS_PROVIDER=file` that is a folder for each. With `postgres` a
name has one value per database, so each worker needs a `SECRETS_DATABASE_URL` of its own: on a shared one, every worker
would hold the control API's credential, which opens all tenants, and the other tenants' keys as well.

A tenant's name becomes part of a namespace, so it is lower-case letters, digits and hyphens.

## A server of your own

`temporal-access` makes the signing keys, the namespaces and the credentials. Run it where the keys are kept, which is
neither on the server nor on a machine of the platform's: who has a private key can open every namespace.

```sh
alias temporal-access='pnpm --silent --filter @agent-platform/temporal-access temporal-access'
export TEMPORAL_KEYS=~/temporal-keys            # the folder of the keys
export TEMPORAL_ADDRESS=temporal.example.com:7233 TEMPORAL_TLS_CA=~/temporal-ca.pem
export TEMPORAL_NAMESPACE='agents-{tenant}'
```

The tenants are those of `config/scopes.json`, or of what `SCOPES_FILE` or `CONFIG_PROVIDER` names.

### 1. The key and the server

```sh
temporal-access key new
```

This writes `jwks.json`, which the server reads, and a private key beside it, which nobody else needs.

The server's settings are in [deploy/temporal/server.yaml](../deploy/temporal/server.yaml), the file our tests run
Temporal 1.32 with. That file is one process with its data in memory: take over the three parts marked **Access** into the
settings of your server, which has storage and addresses of its own.

- `authorization`: which keys to trust, and that every call is checked. Without it the server takes anyone's call.
- `tls.frontend`: a certificate for the name in `TEMPORAL_ADDRESS`.
- `internal-frontend`: how the server's own system workers get in. It takes calls without a credential, so it must not be
  reachable from outside.

### 2. A namespace and a credential for each tenant

```sh
temporal-access namespace acme                  # --retention-days 30: how long an ended run's history is kept
temporal-access token acme --out acme/temporal  # its worker's credential, 90 days (--days)
temporal-access token --api --out api/temporal  # the control API's, for every tenant of scopes.json
```

`--out` writes a file only its owner can read, in one step, so that a process reading it at that moment does not see half
of it. Without it the credential goes to standard output, to be piped to where it is kept (for the `postgres` provider,
`| platform-config secret set temporal`). The server takes up to a minute to know a new key, and refuses it until then.

Then start the control API and the workers.

## Adding a tenant

1. Add it to `scopes.json`, its ingest token to `INGEST_TOKENS` and its installer's, if it has one, to `INSTALLER_TOKENS`.
2. `temporal-access namespace <tenant>`, and `temporal-access token <tenant>` for its worker.
3. `temporal-access token --api` again: the control API's credential names each namespace, and the old one does not name
   the new tenant's.
4. Restart the control API, which reads `scopes.json` when it starts, and start the worker.

## Removing a tenant

1. Have a manager revoke the admission of each of its jobs: that removes the schedules. Once the tenant is out of
   `scopes.json` the control API no longer looks at its namespace, and schedules left there go on firing.
2. Let its open runs end, or stop them. Stop its worker.
3. Take it out of `scopes.json`, `INGEST_TOKENS` and `INSTALLER_TOKENS`, sign the control API's credential again, and restart the API.

The namespace stays, empty once the retention has passed. The platform's record of its runs stays too. To delete the namespace
with every run in it, once the tenant is out of `scopes.json`:

```bash
temporal-access forget acme
```

A tenant that goes to another installation takes its record along: [Moving a tenant](hosts.md#moving-a-tenant).

## Renewing a credential

Sign it again and replace the secret. The process takes it up within 30 seconds, with no restart, and logs `the Temporal
credential was replaced`. With `SECRETS_PROVIDER=env` it has to be restarted.

A credential ends by itself, and `temporal-access token` prints the day. Nothing reminds you before it: once it has passed,
the worker logs `Temporal does not answer for namespace ...: this worker gets no work` and is no longer ready (`/readyz`).

## Withdrawing a credential

The server cannot refuse a single token before it ends, only everything a key has signed. So a leaked one is withdrawn by
replacing the key:

1. `temporal-access key new`, and give the server the new `jwks.json`. It takes both keys now, and new credentials are
   signed with the new one. Wait a minute.
2. Sign and replace **every** credential: the control API's and each worker's.
3. `temporal-access key list` shows the old key; `temporal-access key retire <id>` (`key retire -- <id>` for an older key
   whose id begins with `-`), and give the server `jwks.json` again. Within a minute it refuses whatever the old key signed.

When it cannot wait, do step 3 straight after step 1: the platform then stands still until step 2 is done.

## Temporal Cloud [Unverified: not tried]

The same settings, without `temporal-access`: namespaces and keys are made in Temporal Cloud.

- The account goes at the end of the pattern: `TEMPORAL_NAMESPACE='agents-{tenant}.a1b2c'`. No `TEMPORAL_TLS_CA`.
- One service account for each worker with write access to its tenant's namespace, one for the control API with write
  access to all. The API key of each is its secret `temporal`.
- Whether one address serves every namespace with one key is not known yet; the platform has one `TEMPORAL_ADDRESS`.

## Moving an installation

For one that already runs in a single namespace (`default`). Runs and schedules do not move, so there is a pause: open
runs end first, then everything is switched together. The commands use Temporal's own
[command line](https://docs.temporal.io/cli). `job-` is what a schedule's name starts with, or `@<scope>.job-` where
`SCHEDULE_SCOPE` is set.

**1. Write down the schedules, and which are paused.** Only Temporal knows, and the new ones all start running unless
their job says `startPaused`.

```sh
old() { temporal "$@" --address localhost:7233 --namespace default < /dev/null; }
old schedule list -o json | jq -r '.[] | .scheduleId | select(startswith("job-"))' > schedules.txt
old schedule list -o json | jq -r '.[] | select(.info.paused) | .scheduleId | select(startswith("job-"))' > paused.txt
```

**2. Take new work away.** Close the hook port, ask people to start nothing, and pause the schedules:

```sh
while read -r id; do old schedule toggle --schedule-id "$id" --pause --reason moving; done < schedules.txt
old workflow count --query 'ExecutionStatus="Running" AND WorkflowType="agentRun"'
```

Wait until the count is 0. A run that waits for an approval or for a reply can take days: decide it, or stop it in the
console.

**3. Stop the control API and the workers, and delete the old schedules.** Left behind they go on firing where no worker
listens, or run every job twice while an old worker is still up. The API has to be stopped first, as it would set them
again.

```sh
while read -r id; do old schedule delete --schedule-id "$id"; done < schedules.txt
```

**4. Set the server up as above**, give the API and the workers their settings, and start them. The API sets the
schedules again from the admitted jobs. Then pause those of `paused.txt` on the console's Jobs page.

A run that was still open is recorded as failed, as its workflow is not in the new namespace. Runs, audit and admissions
are in Postgres and stay.

## When something is wrong

| What you see | What it is |
| --- | --- |
| `Failed to connect before the deadline` | nothing answers there, or the certificate is not trusted: often `TEMPORAL_TLS_CA` is missing |
| `over TLS, TEMPORAL_ADDRESS must be a name` | the address is an IP address |
| `Request unauthorized` | the credential does not name that namespace, has ended, or was signed by a key the server does not have. The server says the same of a namespace that does not exist |
| `refuses the signing key` | the server does not have the newest `jwks.json`, or has not read it again yet |
| `Temporal at ... answers a caller with no credential`, and the control API does not start | the server has no `authorization`, or the address is that of its `internal-frontend` |
| `the Temporal namespace of acme does not answer` | that tenant only: its namespace is not made, or the API's credential was signed before the tenant was added |
| runs start and stay `running` | the API and the worker have different `TEMPORAL_NAMESPACE` or `TASK_QUEUE` |

Temporal's command line reads `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` too, and does not know `{tenant}`: name the
namespace yourself. With a tenant's credential:

```sh
export TEMPORAL_API_KEY="$(cat acme/temporal)" TEMPORAL_TLS_SERVER_CA_CERT_PATH="$TEMPORAL_TLS_CA"
temporal schedule list --namespace agents-acme
```
