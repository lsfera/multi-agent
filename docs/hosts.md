# Running the platform on several hosts

For an operator who runs the platform on virtual or physical machines with Docker, without Kubernetes and without Swarm.
Why it is built this way is in [scaling-plan.md](scaling-plan.md).

**What this covers.** The gateway, the console, the API, webhooks and workers. Postgres, Temporal and sign-in are
services that you already run, or a cloud's: the hosts get their addresses and credentials. Clusters of those on your
own machines are the plan's S4, and installed tool servers on every worker host are S5; until then the installer runs on one
host, as [mcp.md](mcp.md) says.

## The idea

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

**Content of your own.** The content image holds the agents, skills, jobs, catalogs and `scopes.json` of this repository.
For yours, build from a copy of the repository and push to a registry of your own; it prints how to install the result:

```bash
deploy/release/push.sh registry.example.com/platform
```

## The folder of an installation

You describe an installation in a folder, on the machine you release from:

```
platform.env           the API's settings: DATABASE_URL, TEMPORAL_ADDRESS, OIDC_ISSUER, INGEST_TOKENS, ...
own-machines.env       only without a balancer: SHARED_ADDRESS, TLS_CERTIFICATE_FILE, TLS_KEY_FILE
control/<host>.env     DOCKER_HOST=ssh://ops@10.0.0.11, and HOST_ADDRESS=10.0.0.11 without a balancer
workers/<host>.env     DOCKER_HOST=ssh://ops@10.0.0.21 and TENANTS=acme globex
tenants/<id>.env       that tenant's worker: CONTROL_API_URL, INGEST_TOKEN, TEMPORAL_ADDRESS, model keys, ...
```

It holds secrets, so keep it out of git, or encrypted.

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
were. Correct the folder and run it again.

**Going back** is running the earlier release's `release.sh`. The database is left as the later one made it, and
`DATABASE_VERSION` in both `release.env` files says whether that differs. *Con:* one release back is what every update
tries, as the old API works on the new tables until it is replaced. Further back nothing is tried.

**Copies of earlier releases' content stay on the hosts** until you delete them: `docker volume ls --filter name=content`.

## With a balancer in front (a cloud)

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

## On machines of your own

The control hosts share one address, `SHARED_ADDRESS` (for example `10.0.0.10/24`): people, senders of events and workers
use that one. One host has it at a time, and its gateway spreads the requests over all control hosts. When that host is
lost or not ready, another takes the address within seconds.

- All control hosts must be on one network, `SHARED_ADDRESS` must be free on it, and each host's `HOST_ADDRESS` is its own
  address there. Most clouds' networks do not let an address move this way: use their balancer.
- The hosts agree over the VRRP protocol (IP protocol 112), so a firewall between them must let it through. If another
  group on the network uses VRRP too, give this one its own `ADDRESS_ID` (1 to 255) in `own-machines.env`.
- With `TLS_CERTIFICATE_FILE` and `TLS_KEY_FILE` (paths in the folder), the gateway takes HTTPS. A renewed certificate
  needs a release.

| Port | What | Who may reach it |
|---|---|---|
| 443 | people, webhooks and other platforms, over HTTPS | everyone who uses the platform |
| 8080 | the same over plain HTTP, and `/readyz` | the control hosts; nobody else, once there is a certificate |
| 8444, 8081 | what workers and the installer call, over HTTPS and over plain HTTP | worker hosts |
| 8787, 8788 | the API and the webhooks, from one control host's gateway to another's | control hosts only |

**The firewall is yours to set.** Docker opens the ports it publishes past `ufw` and `firewalld`, so filter in front of the
machines, or in Docker's `DOCKER-USER` chain.

## When a host is lost

Tried with three machines, each of them control and worker host, with runs under way
(`deploy/hosts/hosts-test.mjs`, in CI). The machine that had the shared address was killed:

- Another had the address after about 3 s. Requests in between waited or failed, and each that failed succeeded when it was
  tried again 5 s later.
- No run was lost, and there were never more at work than their job allows.
- **A run whose model call was on the lost machine waits up to 2 minutes** before another worker makes the call again: that
  is when Temporal gives the call up.
- When the machine came back, its containers started by themselves. The address stayed where it was.

In a release of all three machines a caller had at most one connection cut each time the address moved. A browser makes
such a request again by itself.

**Taking a host out.** For a worker host, leave its `TENANTS` empty, release, and then delete its file. For a control host,
run `docker compose --project-name platform-control down` on it first, then delete its file and release: a host that only
lost its file would go on answering, and could keep the shared address. One that is lost for good needs its file
deleted, or the next release stops at it.

## Limits to know

- **Secrets are readable on the hosts.** Settings, and the certificate's key, are given to containers as environment
  variables: whoever may use Docker on a host can read them.
- **Between control hosts, and on port 8081, tokens travel over plain HTTP.** Those ports need a network of their own, or
  a firewall. On machines of your own, workers can use `https://…:8444` instead, if a public authority issued the
  certificate: there is no setting yet for one of your own.
- **A worker host holds the credentials of all its tenants.** Give a tenant hosts of its own by naming it only there.
- **Each worker may use 768 MB** (`WORKER_MEMORY` in `workers/<host>.env`). A tenant has a worker on each of its hosts, busy or not:
  about 100 MB at rest and 320 MB with 100 runs under way (measured).
- **Limits per minute are counted by each API instance**, so three hosts let through up to three times as many. The limits on
  runs at work are exact.
