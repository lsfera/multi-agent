# Running the platform on machines with Docker

For an operator who runs the platform on virtual or physical machines, without Kubernetes and without Swarm. There are two
ways, and one command, `release.sh`, for both:

| | [One machine](#one-machine) | [Several hosts](#several-hosts) |
|---|---|---|
| For | a pilot, a small installation | what must survive the loss of a machine |
| Postgres and Temporal | on the machine, set up for you | yours, or a cloud's: you give their addresses and credentials |
| When a machine is lost | you start another from a copy of the database | the others go on |
| During a release | away for some seconds | nobody notices |

Sign-in is yours in both: any provider that speaks OpenID Connect. Clusters of Postgres and Temporal on your own machines
are step S4 of [scaling-plan.md](scaling-plan.md), which also says why it is built this way. Installed tool servers on every
worker host are S5; until then the installer runs on one host, as [mcp.md](mcp.md) says.

## Several hosts, the idea

Every host of a group runs the same containers, so nothing has to decide what runs where.

| Group | What each host runs | How many |
|---|---|---|
| **control** | the gateway, the console, the API, and the API once more for webhooks and calls from other platforms | 2 at least; 3 to update one and still survive the loss of another |
| **worker** | one worker for each tenant it works for | 2 at least |

One machine may be in both groups. Adding a host is adding a file and running the release again.

## Get a release

Every change that reaches `main` and passes its tests becomes a release, named after its day and commit. It is one small
image that holds `release.sh`, the hosts' Compose files and `release.env`, which names the platform's images by digest:

```bash
from=ghcr.io/lsfera/multi-agent/platform/release:2026-12-24-a2f5afb     # or latest
mkdir release && docker run --rm $from | tar -x -C release
cat release/release.env                                      # its name, the version of its database, its images
```

The images are for AMD and ARM processors and are signed by this repository's CI. To check that with
[cosign](https://docs.sigstore.dev/cosign/) before you use a release:

```bash
cosign verify $from --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/lsfera/multi-agent/.github/workflows/ci.yml@refs/heads/main
```

The release names its images by digest, so this one check covers them all.

**Content of your own.** The content image holds what the platform reads from git. In this repository's releases that
is the examples of a made-up tenant, `acme`, which are not used if you have no tenant of that name, and a pack and two tool
servers that any tenant may take. For yours, work in a copy of the repository:

1. Put what is one tenant's in `tenants/<tenant>/`, as `agents`, `jobs` and `skills` ([tenants/README.md](../tenants/README.md)).
   What several use goes in `agents/specs` and `skills`, the databases and other platforms they reach in `db-catalog` and
   `peer-catalog`.
2. Name each tenant in `config/scopes.json`, with the skills, databases and peers it has.
3. Push to a registry of your own. It prints how to install the result:

   ```bash
   deploy/release/push.sh registry.example.com/platform
   TENANTS="northwind" deploy/release/push.sh registry.example.com/northwind      # for an installation of its own
   ```

With `TENANTS` the content holds those tenants' folders, their part of `scopes.json`, and of the shared skills, databases and
peers only the ones they are listed for. **`agents/specs`, `mcp-catalog` and `packs` always go along whole**, as they are offered
to every tenant: keep what is one customer's out of them. The code of the platform is in the images either way.

## The folder of an installation

You describe an installation in a folder, on the machine you release from. What each container gets:

```
platform/              the API's
  settings.env           its settings, one NAME=value on each line: OIDC_ISSUER, OIDC_CLIENT_ID, ...
  scopes.json            the tenants, and what each may use (config-scopes.md)
  secrets/<name>         one file for each secret
  ca.pem                 only for an authority of your own (sign-in, a model): trusted beside the public ones
tenants/<id>/          the same for that tenant's worker: settings.env, secrets/<name>
gateway/               tls.crt and tls.key, for HTTPS
```

And the machines, in one of two forms:

```
machine.env            one machine that runs everything: DOCKER_HOST=ssh://ops@10.0.0.11, or empty for this one

control/<host>.env     several: DOCKER_HOST=ssh://ops@10.0.0.11, and HOST_ADDRESS=10.0.0.11 without a balancer
workers/<host>.env     DOCKER_HOST=ssh://ops@10.0.0.21 and TENANTS=acme globex
own-machines.env       only without a balancer: SHARED_ADDRESS
```

- **A container reads its folder in `/settings`**, and only its own: a setting that names a file says `/settings/<file>`.
  Docker's own commands show none of it. Files in `secrets/` are read again while the container runs, so a new one is taken up
  without a restart; any other change replaces the container.
- **A value with a `#` needs quotes**, or the rest of it would be taken for a comment. `release.sh` refuses one without.
- **The folder holds secrets.** Keep it out of git, or encrypted, and keep a copy of it.

## One machine

You need a machine with Docker (4 GB of memory carry about six tenants [Unverified]), a name for it, a certificate for that
name, and a client in your sign-in provider that may return to `https://<name>/callback`.

1. Make the folder. `machine.env` and three more things are all you write:

   ```
   machine.env              DOCKER_HOST=ssh://ops@10.0.0.11
   platform/settings.env    OIDC_ISSUER=https://…  and OIDC_CLIENT_ID=…
   platform/scopes.json     {"levels": ["organization", "tenant"], "organization": {},
                             "tenants": {"acme": {"teams": [], "secrets": []}}}
   gateway/                 tls.crt and tls.key
   ```

   Each tenant's model key goes in `tenants/<id>/settings.env` ([agent-spec.md](agent-spec.md)).
2. Run `release/release.sh <folder>`. It takes less than a minute once the images are there.

What nobody should have to think up is made there and kept in your folder: the passwords (`base/`), the keys and the
certificate that Temporal is known by (`keys/`), and the credentials of the API and of each worker (`generated.env`,
`secrets/temporal`). Your own `settings.env` goes before `generated.env`. **`keys/` signs credentials that open every tenant's
runs.** No container keeps it, but each release hands it to one on the machine for some seconds.

- **Another tenant** is another name in `scopes.json` and a release. To remove one, take it out there, delete `tenants/<id>/`
  and release: its worker goes, its runs and records stay.
- **The credentials for Temporal last a year.** Any release renews those that are two months old, so run one at least
  every ten months; it says until when they serve. After that date the API and the workers are refused until you do.
- **If the folder gets into the wrong hands**, delete `keys/`, `base/` and every `generated.env` in it, and release: all of them
  are made anew, and Temporal, the database and the API refuse the old ones. Then replace your own secrets. This release takes
  some ten seconds more for each tenant: its old worker finishes the calls it is making, and waits that long for a Temporal
  that lets it in no more.
- **Only 80 and 443 are open** (`HTTP_PORT` and `HTTPS_PORT` in `machine.env`). Postgres and Temporal can be reached from
  the machine's containers only.
- **A release replaces the API and the workers**, so people wait for some seconds. Runs go on after it.

### Copies of the database

Each night at 02:00 UTC the whole database is copied, with Temporal's, and 14 copies are kept (`BACKUP_AT` and
`BACKUP_DAYS` in `machine.env`). A release of another version makes one first. **They are on the same machine**, so bring one
away regularly, from wherever the folder is:

```bash
release/backup.sh <folder> <where to>      # makes one now, and prints its file
```

A copy holds everything the platform remembers, content included: keep it as you keep the folder.

**To be told when the copies stop**, put an address in `machine.env`:

```
ALERT_URL=https://hooks.slack.com/services/…
```

- It gets a message (`POST` with `{"text": "…"}`) when the newest copy is more than 25 hours old, one each day while
  that lasts, and one when there is a new copy. Slack, Mattermost and Google Chat take it as it is. Teams wants a card, so it
  needs something in between.
- **The first message comes with the release**, and says that the copies are watched. If none comes, the address is wrong:
  the end of `release.sh` says what the alarm did last, and so does `docker logs platform-base-alarm-1`. An address that does not
  take a message does not stop a release.
- What sends it sees the name and the age of the newest copy and nothing else. The address is kept as the secrets are.
- **A machine that is off tells nobody.** Have something elsewhere ask `https://<name>/readyz`, which answers 200 when all is
  well. The copies you bring away are not watched either.

Without an address, only `docker ps` shows it: the container `platform-base-backup-1` is unhealthy.

**When the machine is lost**, put the new one's address in `machine.env` and start it from a copy:

```bash
release/release.sh <folder> --restore <copy>
```

- What happened after the copy was made is forgotten, and runs go on from where they were in it. **A write made in between is
  made again**, with the same key, so a system that knows its keys takes it once. One that does not may do it twice.
- Admitted jobs, schedules, records and open approvals are as they were in the copy.
- It refuses a machine that has a database. To put a copy over one, first run on the machine
  `docker compose --project-name platform-base down` and `docker volume rm platform-database`. **That deletes the database.**

This is tried with every change (`deploy/hosts/one-machine-test.mjs`): installed from nothing, another release while a run
waits for its approval, the machine thrown away, another started from the copy, and the approval given there.

### From one machine to several

Not tried yet. The folder stays: replace `machine.env` by `control/` and `workers/`, and give `platform/` and each tenant the
addresses of a Postgres and a Temporal of your own (S4), after moving the database there.

## Release

```bash
release/release.sh <folder>
```

The same command does the first installation, a new version, a changed setting, one more host and one more tenant. It
reaches the hosts through Docker (`DOCKER_HOST`), so they need nothing but Docker. It:

1. checks the whole folder, before it touches a machine;
2. changes the database, once (`MIGRATE=only`);
3. updates the control hosts one at a time: each stops taking requests, finishes those it has, is replaced, and must be
   ready before the next one is touched;
4. updates the worker hosts one at a time. A worker finishes the model and tool calls it is making (up to 2 minutes),
   and the others take the rest;
5. removes the worker of a tenant that a host no longer works for.

If a host does not get ready, it stops there, shows what that host's API or worker said, and leaves the others as they
were. Correct the folder and run it again. On one machine it makes the keys and sees to Postgres and Temporal before step 2.

**Going back** is running the earlier release's `release.sh`. The database is left as the later one made it, and
`DATABASE_VERSION` in both `release.env` files says whether that differs. *Con:* one release back is what every update
tries, as the old API works on the new tables until it is replaced. Further back nothing is tried.

**Copies of earlier releases' content stay on the hosts** until you delete them: `docker volume ls --filter name=content`.

**From a release up to 2026-12-24**, move `platform.env` to `platform/settings.env`, each `tenants/<id>.env` to
`tenants/<id>/settings.env`, and the certificate to `gateway/`. The next release then replaces every container.

## Several hosts

### With a balancer in front (a cloud)

Leave out `own-machines.env`. Each host's gateway sends requests only to its own containers, and the balancer chooses
the host:

| | Port on each host | Who may reach it |
|---|---|---|
| The console, its API, `/hooks` and `/a2a` | 8080 | the public balancer, which holds the certificate |
| What workers and the installer call | 8081 | worker hosts only, through a balancer inside the network |

- Health check: `GET /readyz` on 8080, for both ports. It fails when the host's API cannot reach Postgres or Temporal,
  and at once when the host is being updated.
- Set `DRAIN_SECONDS` in each `control/<host>.env` (15 by default) to more than two of the balancer's checks, so that it has seen the
  host go before it does.
- The balancer must let a request stay open for minutes: the console's live updates are one long answer.

### On machines of your own

The control hosts share one address, `SHARED_ADDRESS` (for example `10.0.0.10/24`): people, senders of events and workers
use that one. One host has it at a time, and its gateway spreads the requests over all control hosts. When that host is
lost or not ready, another takes the address within seconds.

- All control hosts must be on one network, `SHARED_ADDRESS` must be free on it, and each host's `HOST_ADDRESS` is its own
  address there. Most clouds' networks do not let an address move this way: use their balancer.
- The hosts agree over the VRRP protocol (IP protocol 112), so a firewall between them must let it through. If another
  group on the network uses VRRP too, give this one its own `ADDRESS_ID` (1 to 255) in `own-machines.env`.
- With `gateway/tls.crt` and `gateway/tls.key` the gateway takes HTTPS. A renewed certificate needs a release.

| Port | What | Who may reach it |
|---|---|---|
| 443 | people, webhooks and other platforms, over HTTPS | everyone who uses the platform |
| 8080 | the same over plain HTTP, and `/readyz` | the control hosts; nobody else, once there is a certificate |
| 8444, 8081 | what workers and the installer call, over HTTPS and over plain HTTP | worker hosts |
| 8787, 8788 | the API and the webhooks, from one control host's gateway to another's | control hosts only |

**The firewall is yours to set.** Docker opens the ports it publishes past `ufw` and `firewalld`, so filter in front of the
machines, or in Docker's `DOCKER-USER` chain.

### When a host is lost

Tried with three machines, each of them control and worker host, with runs under way
(`deploy/hosts/hosts-test.mjs`, in CI). The machine that had the shared address was killed:

- Another had the address after about 3 s. Requests in between waited or failed, and each that failed succeeded when it was
  tried again 5 s later.
- No run was lost, and there were never more at work than their job allows.
- **A run whose model call was on the lost machine waits up to half a minute** before another worker makes the call again: a
  worker says every 10 s that a call is still going, and Temporal gives the call up after 30 s without a sign.
- When the machine came back, its containers started by themselves. The address stayed where it was.

In a release of all three machines a caller had at most one connection cut each time the address moved. A browser makes
such a request again by itself.

**Taking a host out.** For a worker host, leave its `TENANTS` empty, release, and then delete its file. For a control host,
run `docker compose --project-name platform-control down` on it first, then delete its file and release: a host that only
lost its file would go on answering, and could keep the shared address. One that is lost for good needs its file
deleted, or the next release stops at it.

## Limits to know

- **Whoever may use Docker on a host can read its secrets.** They are files on volumes, for each container its own, and
  Docker's commands do not show them; but who controls Docker controls the host.
- **Between control hosts, and on port 8081, tokens travel over plain HTTP.** Those ports need a network of their own, or
  a firewall. On machines of your own, workers can use `https://…:8444` instead.
- **A worker host holds the credentials of all its tenants.** Give a tenant hosts of its own by naming it only there.
- **Each worker may use 768 MB** (`WORKER_MEMORY` in `workers/<host>.env`). A tenant has a worker on each of its hosts, busy or not:
  about 100 MB at rest and 320 MB with 100 runs under way (measured).
- **Limits per minute are counted by each API instance**, so three hosts let through up to three times as many. The limits on
  runs at work are exact.
