# Running the platform on machines with Docker

For an operator who runs the platform on virtual or physical machines, without Kubernetes and without Swarm. There are two
ways, and one command, `release.sh`, for both:

| | [One machine](#one-machine) | [Several hosts](#several-hosts) |
|---|---|---|
| For | a pilot, a small installation | what must survive the loss of a machine |
| Postgres and Temporal | on the machine, set up for you | [on three control hosts](#postgres-and-temporal-on-the-control-hosts), a copy on each, set up for you; or yours, or a cloud's: you give their addresses and credentials |
| When a machine is lost | you start another from a copy of the database | the others go on |
| During a release | away for some seconds | nobody notices. With the database on them, nothing can be saved for some seconds when Postgres is replaced too |

A tenant can go from an installation that it shares to one of its own, and back:
[Moving a tenant](#moving-a-tenant).

Sign-in is yours in both: any provider that speaks OpenID Connect. Tool servers that a tenant admin grants in the console run
[on every worker machine](#tool-servers). Why it is built this way is in [scaling-plan.md](scaling-plan.md).

## Several hosts, the idea

Every host of a group runs the same containers, so nothing has to decide what runs where.

| Group | What each host runs | How many |
|---|---|---|
| **control** | the gateway, the console and its [user manual](user-guide.md), the API, and the API once more for webhooks and calls from other platforms | 2 at least; 3 to update one and still survive the loss of another |
| **worker** | one worker for each tenant it works for, and the [tool servers](#tool-servers) those tenants were granted | 2 at least |

One machine may be in both groups. Adding a host is adding a file and running the release again.

## Get a release

Every change that reaches `main` and passes its tests becomes a release, named after its day and commit. It is one small
image that holds `release.sh`, the hosts' Compose files and `release.env`, which names the platform's images by digest:

```bash
from=ghcr.io/lsfera/multi-agent/platform/release:2026-12-24-a2f5afb     # or latest
mkdir release && docker run --rm $from | tar -x -C release
cat release/release.env                                      # its name, the version of its database, its images
```

Each release has [a page](https://github.com/lsfera/multi-agent/releases) that says what changed and
[what each package holds](../deploy/release/packages.md). Take the command from there. The page that GitHub makes for a package shows whatever
was pushed last as "Latest", which is the signature and not the image.

The images are for AMD and ARM processors and are signed by this repository's CI. To check that with
[cosign](https://docs.sigstore.dev/cosign/) before you use a release:

```bash
cosign verify $from --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/lsfera/multi-agent/.github/workflows/ci.yml@refs/heads/main
```

The release names its images by digest, so this one check covers them all.

**What has become known of it since.** Vulnerabilities are found in packages long after a release was made. Each day the workflow
[watch](../.github/workflows/watch.yml) looks for them in the last release, and fails when one that is high or critical has been
mended in an image of ours. To look at the release that you run, from the repository:

```bash
deploy/release/scan.sh release ghcr.io/lsfera/multi-agent/platform      # the folder you unpacked above
```

It needs only Docker, and counts for each image what has been mended somewhere. **"For us to mend"** is a package of the system
or of npm in an image of ours. A later release is without it, so install that. The rest is inside programs that others build:
Dex, Postgres, Docker's own command. That waits for their next version, which Renovate proposes. A finding says that a package
has a known fault, not that the platform can be attacked through it.

A release is made when files of ours change, and takes the newest packages of the systems under its images on that day. If only
those packages are newer, have it built again: *Run workflow* of [ci](../.github/workflows/ci.yml) on `main`, with *rebuild*. The
new release has that day in its name and passes the same tests. *Con:* somebody has to do it. The watch makes no release by itself.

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

The same files are not released twice. `AGAIN=on` makes another release of them, for the newest system packages.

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
  secrets/installer      its tool servers' installer signs in to the API with this one
tools/config.json      only for tools' images in a registry that asks for a login
gateway/               tls.crt and tls.key, for HTTPS
```

And the machines, in one of two forms:

```
machine.env            one machine that runs everything: DOCKER_HOST=ssh://ops@10.0.0.11, or empty for this one

control/<host>.env     several: DOCKER_HOST=ssh://ops@10.0.0.11, and HOST_ADDRESS=10.0.0.11 without a balancer
workers/<host>.env     DOCKER_HOST=ssh://ops@10.0.0.21 and TENANTS=acme globex, or POOL=<name> (below); TOOLS=off for no tool
                       servers there; WORKER_QUIET_MINUTES=10 with nothing to do, and a tenant's worker stops
own-machines.env       only without a balancer: SHARED_ADDRESS, and CLUSTERS=on to keep Postgres and Temporal there too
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
certificate that Temporal is known by (`keys/`), and the credentials of the API, of each worker and of the installer
(`generated.env`, `secrets/temporal`, `secrets/installer`). Your own `settings.env` goes before `generated.env`. **`keys/` signs credentials that open every tenant's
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

The folder stays: fetch a copy with `backup.sh`, replace `machine.env` by `control/`, `workers/` and `own-machines.env` with
`CLUSTERS=on` ([below](#postgres-and-temporal-on-the-control-hosts)), and start the new machines from the copy with
`--restore`. The name that people use then leads to `SHARED_ADDRESS`. Tried by hand on 2026-12-25, not with every change: it
took 74 s with a small database. What happens on the old machine after the copy is forgotten, so stop it before you make one:
`docker compose --project-name platform-control down`, and the same for each `worker-<tenant>`.

## Release

```bash
release/release.sh <folder>
```

The same command does the first installation, a new version, a changed setting, one more host and one more tenant. It
reaches the hosts through Docker (`DOCKER_HOST`), so they need nothing but Docker. It:

1. checks the whole folder, before it touches a machine;
2. changes the database, once (`MIGRATE=only`);
3. updates the control hosts one at a time: each stops taking requests, finishes those it has, is replaced, and must be
   ready before the next one is touched. The one with the shared address comes after the others, and last the one whose
   Postgres writes;
4. updates the worker hosts one at a time. A worker finishes the model and tool calls it is making (up to 2 minutes),
   and the others take the rest;
5. removes the worker and the tool servers of a tenant that a host no longer works for.

On each worker host the installer of tool servers comes first. The servers themselves are left as they are.

It gets the images of a host before it stops anything there. A download that fails is tried three times more, after 5, 15 and
45 seconds. If the images still do not come, it says why and ends: run it again later, and what has arrived is not downloaded twice.

If a host does not get ready, it stops there, shows what that host's API or worker said, and leaves the others as they
were. Correct the folder and run it again. Where Postgres and Temporal are on your machines it makes the keys and sees to both
before step 2: with several machines, only to the copies that are not well, and to the others with their machine in step 3.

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
| The console, its API, `/manual/`, `/hooks` and `/a2a` | 8080 | the public balancer, which holds the certificate |
| What workers and the installer call | 8081 | worker hosts only, through a balancer inside the network |

- Health check: `GET /readyz` on 8080, for both ports. It fails when the host's API cannot reach Postgres or Temporal,
  and at once when the host is being updated.
- Set `DRAIN_SECONDS` in each `control/<host>.env` (15 by default) to more than two of the balancer's checks, so that it has seen the
  host go before it does.
- The balancer must let a request stay open for minutes: the console's live updates are one long answer.

### On machines of your own

The control hosts share one address, `SHARED_ADDRESS` (for example `10.0.0.10/24`): people, senders of events and workers
use that one. One host has it at a time, and its gateway spreads the requests over all control hosts. When that host is
lost, or its gateway is, another takes the address within seconds. An API that is not ready does not move it: the gateway
sends people to the others, and each move cuts the connections that are open. A release moves it only when it replaces what
answers at the address, and then changes nothing for 10 s, so that who was cut off can try again.

- All control hosts must be on one network, `SHARED_ADDRESS` must be free on it, and each host's `HOST_ADDRESS` is its own
  address there. Most clouds' networks do not let an address move this way: use their balancer.
- **`HOST_ADDRESS` must be fixed**, and there before Docker starts. When a machine comes up without it, the containers that
  others reach at it do not start, and Docker does not try again: the next release does.
- The hosts agree over the VRRP protocol (IP protocol 112), so a firewall between them must let it through. If another
  group on the network uses VRRP too, give this one its own `ADDRESS_ID` (1 to 255) in `own-machines.env`.
- With `gateway/tls.crt` and `gateway/tls.key` the gateway takes HTTPS. A renewed certificate needs a release.

| Port | What | Who may reach it |
|---|---|---|
| 443 | people, webhooks and other platforms, over HTTPS | everyone who uses the platform |
| 8080 | the same over plain HTTP, and `/readyz` | the control hosts; nobody else, once there is a certificate |
| 8444, 8081 | what workers and the installer call, over HTTPS and over plain HTTP | worker hosts |
| 8787, 8788 | the API and the webhooks, from one control host's gateway to another's | control hosts only |

The ports of Postgres and Temporal on the control hosts are [below](#postgres-and-temporal-on-the-control-hosts).

**The firewall is yours to set.** Docker opens the ports it publishes past `ufw` and `firewalld`, so filter in front of the
machines, or in Docker's `DOCKER-USER` chain.

### Postgres and Temporal on the control hosts

With `CLUSTERS=on` in `own-machines.env`, each control host also keeps a copy of the database and runs a Temporal. Any one of
them can be lost, database and all. You need:

- **Three control hosts.** With two, the one left could not know whether the other is lost or only out of reach. More of them
  share the API's and Temporal's work, but do not let you lose two at once: a write counts when it is on two disks.
- `platform/scopes.json`, as for one machine. The passwords, keys, certificates, credentials and the settings that name them
  are made by `release.sh` and kept in your folder, as [for one machine](#one-machine); what is said there of `keys/`, of
  another tenant and of the credentials' end holds here too.
- Disks that write at once (SSD), and some 1.2 GB of memory on each control host for these parts [Unverified for a large
  installation].

| On every control host | What it does |
|---|---|
| Postgres, run by Patroni | one copy writes, the others follow it. A write counts only when a second machine has it on its disk |
| etcd | where the machines agree which copy writes. More than half of them must be there |
| Temporal | shares the runs out with the others |
| HAProxy | leads the containers beside it to the copy that writes, and to any Temporal; and the workers to Temporal |

One database holds both the platform's and Temporal's tables, as on one machine, so that a copy of it is of one moment.

| Port | What | Who may reach it |
|---|---|---|
| 7233 | Temporal, for the workers: over TLS, with a credential | worker hosts and control hosts |
| 2379, 2380, 5432, 8008, 7234 to 7236, 7239, 7243, 6933 to 6936, 6939 | the copies, from one machine to another | control hosts only |

All but 6933 to 6939 speak TLS. They ask for a certificate that only the control hosts have, except Postgres, which asks for
a password, 7243, which asks for a credential, and 8008, where anyone may read how a copy is, but only a certificate changes
anything. **6933 to 6939 take anyone's word for which machines there are, in plain text.** They carry no data and no
credentials, but who reaches them could disturb Temporal: so the firewall matters here.

Workers know Temporal by a name, which `release.sh` gives them the shared address for. So the address also leaves a host
whose HAProxy is gone.

**When a machine is lost** while its copy of Postgres is the one that writes, another one takes over after 18 to 25 s (measured), and
the API is ready some seconds later. Until then nothing can be saved: the console keeps what it shows, says that the platform is
not answering and goes on by itself, runs stand still and go on by themselves, and a sender of events must send again. Nothing
that was confirmed is lost. When the machine comes back, its copy follows the new one by itself.

**A machine that is lost for good** is replaced: delete its two files, write those of the new one, and release. The new machine
takes the old one's place, and copies the database from the others. The others are told of it before anything moves, and it can
have the shared address only once they all know it. `release.sh` changes nothing while a control host does not answer, so do
this before the next release.

**When two of three are lost at once**, nothing writes any more, to be safe. `backup.sh` still fetches a copy from the last
one, and three machines can start from that. What was written in the last moment may be missing: it had to reach two machines,
and those can be the two that are lost.

**A release** replaces Postgres and Temporal only when their version or their settings changed, one host at a time with the
rest. The copy that writes is replaced last, so another takes over in good order, once: nothing could be saved for some 6 s of
a release that took 107 s (measured).

**Copies of the database** are made every night by every control host, of its own copy, as [described for one
machine](#copies-of-the-database): `BACKUP_AT`, `BACKUP_DAYS` and `ALERT_URL` go in `own-machines.env`. So they survive the loss
of a machine, but not of the room it stands in: bring one away with `backup.sh`, which takes it from the first host that is well.
`release.sh <folder> --restore <copy>` starts from one. It refuses machines that have a database: to put a copy over one, run on
every control host `docker compose --project-name platform-control down`, the same for `platform-base`, and
`docker volume rm platform-database platform-etcd`. **That deletes the database.**

**If the folder gets into the wrong hands**, do as for one machine. The machines cannot talk to each other with half of them
on the new certificate, so this release stops all of them for a minute or two.

### When a host is lost

Tried with three machines, each of them control and worker host, with runs under way (`deploy/hosts/hosts-test.mjs`, in CI),
once with Postgres and Temporal elsewhere and once with a copy of each on every machine. The machine that had the shared
address was killed, or the one whose Postgres wrote:

- Another had the address after about 3 s. Requests in between waited or failed, and each that failed succeeded when it was
  tried again 5 s later.
- No run was lost, and there were never more at work than their job allows.
- **A run whose model call was on the lost machine waits up to half a minute** before another worker makes the call again: a
  worker says every 10 s that a call is still going, and Temporal gives the call up after 30 s without a sign.
- When the machine came back, its containers started by themselves. The address stayed where it was, and its Postgres
  followed the new one.
- **With the database on the machines**, requests that save something failed for up to half a minute, and every one succeeded
  when it was tried again. A machine replaced for good was in its place after some two minutes, with a small database, and
  all three were back from a fetched copy after 74 to 90 s.

In a release of all three machines a caller had at most one connection cut each time the address moved. A browser makes
such a request again by itself.

**Tool servers in the same test.** With the server and its installer gone from one of three machines, 9 runs of 8 calls each went on
where the server still ran, and all succeeded. The same when a whole machine was lost.

**Taking a host out.** For a worker host, leave its `TENANTS` or `POOL` empty, release, and then delete its file. For a control host,
run `docker compose --project-name platform-control down` on it first, then delete its file and release: a host that only
lost its file would go on answering, and could keep the shared address. One that is lost for good needs its file
deleted, or the next release stops at it.

## Tool servers

A tenant admin grants a server from the **Catalog** in the console ([mcp.md](mcp.md)), and it then runs on every worker machine of that
tenant, one copy on each. A worker calls the one beside it. If that one is down, the call is made by a worker on another machine.
Which servers there are to grant is in the release's content (`mcp-catalog/`).

Each worker machine has, besides its workers:

| Container | What it does | Memory (measured) |
|---|---|---|
| `platform-tools-installer-1` | has Docker run what was granted, and nothing else | 51 MB |
| `platform-tools-issuer-1` | gives out the tokens that servers ask their callers for | 14 MB |
| `mcp-<server>-<tenant>` | a server. It cannot write to its disk, and reaches only what its entry says | 256 MB at most, unless its entry asks for more |

**You need** Docker 28 or later on the worker machines, and a credential for each tenant's installer. With `machine.env` or
`CLUSTERS=on` it is made for you. Otherwise make one yourself for each tenant (`openssl rand -hex 24`), another than its `INGEST_TOKEN`,
and put it in both places:

```
platform/settings.env               INSTALLER_TOKENS=acme=…,globex=…
tenants/acme/secrets/installer      the same value, alone in the file
```

A tenant without the file has no tool servers, and `release.sh` says so.

- **An image in a registry that asks for a login**: put a Docker configuration in `tools/config.json`, as `docker login` writes it.
  It must hold the login itself, and not name a program that keeps it (`credsStore`). The machines get it, so use a login that may only
  read.
- **The installer controls the machine's Docker, and so the machine.** It takes no calls, and runs only images that the release's catalog
  names by digest. If you do not want that on a machine, say `TOOLS=off` in its file (or in `machine.env`): it then has neither an
  installer nor servers, and its worker leaves calls to installed servers to other machines.
- **When a server does not come up**, the console says why, for each machine. The rest is in `docker logs platform-tools-installer-1`.
- A changed secret of a server is taken up when the server is granted again.
- Docker's socket is taken to be at `/var/run/docker.sock`; `DOCKER_SOCKET` in the host's file names another.

## Workers only while there is work

A tenant's worker takes some 240 MB with nothing to do. So the installer of its machine stops it after ten minutes without work, and
starts it again

- for a run, however it began: by a person, a webhook, a schedule or another agent. An approval or an answer that a run waited
  for does the same;
- when an agent was changed, or something it uses, as it is the worker that registers an agent as it is then;
- once when the installer itself starts, as it cannot know what it missed.

Measured on one machine, with the worker asleep and the run's own steps included: a run asked for its first approval 5 s after it
was started, one that was approved had ended 7 s later, and a changed agent was registered after 11 s. To ask for them costs little: with
50 tenants asleep on three machines, Temporal used 0.12 of a processor's core for it, and the API 0.07.

- **The time** is `WORKER_QUIET_MINUTES` in the machine's file, or in `machine.env`: 10 if you say nothing, and 0 for workers that
  never stop.
- **A worker that Docker shows as `Exited (0)` is no fault.** `docker logs platform-tools-installer-1` says when it stopped one, and why it
  started it. One that you stop by hand is started again when there is work.
- **It needs the installer.** With `TOOLS=off`, or for a tenant without `secrets/installer`, a worker always runs.
- *Con:* while the installer of a machine is down, a worker that sleeps there goes on sleeping. With several machines each has an
  installer, and one that works is enough. With one machine the runs wait until it is back; Docker starts it again by itself.
- A worker that cannot serve one of its agents, for a key that is not bound, does not stop: it tries again every half minute.

## Pools of worker machines

With more than a few machines, name whom they work for in one place. A tenant names its pool in `platform/scopes.json`, and a machine
says `POOL` instead of `TENANTS`:

```
platform/scopes.json     "tenants": {"acme": {…}, "globex": {…}, "northwind": {…, "pool": "northwind"}}
workers/one.env          DOCKER_HOST=…  and POOL=shared
workers/two.env          DOCKER_HOST=…  and POOL=shared
workers/three.env        DOCKER_HOST=…  and POOL=northwind
```

- **A tenant that names none is in the pool `shared`.** Tenants of one pool share its machines, each with a worker of its own on every one. *Con:*
  a machine has the credentials of all its tenants, those of their tool servers too, so whoever breaks into it has them all. A tenant
  that must not share gets a pool of its own.
- **All jobs of a tenant use the same workers**, each job up to its own limit ([jobs.md](jobs.md#how-many-runs-at-once)).
- To move a tenant to another pool, change its `pool` and release. A worker that goes finishes the calls it has begun, and the runs go on
  in the other pool.
- `release.sh` stops at a pool that no tenant names, as every worker of that machine would go for a name that was misspelt. It says so when a
  tenant's pool has no machine: that tenant's runs wait.

**More machines for more work.** The API measures how much a pool has to do, and says it over OpenTelemetry
([observability.md](observability.md)):

| | |
|---|---|
| The number | `agent_platform.pool.runs_at_work`, one for each `pool`, every 15 s |
| What it is | the runs at work of the pool's busiest tenant, a team's members included. Runs that wait for a person or for their turn do not count |
| Machines needed | the number divided by `WORKER_STEPS` (100), rounded up: each machine has one worker of each tenant, and a run makes one call at a time |
| With several APIs | each says the same number. Take the largest, not the sum |
| Switched on by | `OTEL_METRICS_EXPORTER=otlp` and `OTEL_EXPORTER_OTLP_ENDPOINT=…` in `platform/settings.env` |

On machines of your own a person adds one: a file in `workers/` and a release. Until then nothing is lost, and calls wait for a worker that is
free. A cloud's group of machines can follow the number; how is not written yet (D5 of [deployment-plan.md](deployment-plan.md)). Keep two machines
at least, so that one can be lost, and look at their memory and processor too: the number knows neither.

## Telling a channel that an approval waits

An approval that nobody answers in time is not done, and its run ends. Approvers see what waits in the console, if they
look. To tell them, give a tenant a chat channel:

```
platform/scopes.json              "acme": {"teams": [], "secrets": [], "approvalsChannel": "acme-approvals"}
platform/secrets/acme-approvals   https://hooks.slack.com/services/…
platform/settings.env             CONSOLE_URL=https://<name>
```

```
An approval waits for an answer:
• `stripe.createInvoice`, amount 120, job refund-requests, answer by 14:50 UTC
https://<name>/#/approvals
```

- **A message holds the tool, the amount, the job and the time**, and no more: whoever reads the channel may not be allowed to
  read the run. The answer is given in the console, by who may give it.
- It comes within some 10 seconds, and what comes together is one message. Each approval is told of once; twice only if the API
  stopped just then.
- Slack, Mattermost and Google Chat take it as it is (`POST` with `{"text": "…"}`). Teams wants a card, so it needs something in
  between.
- **A channel that takes no message** is tried again after 10 seconds, then a little less often each time, up to every 10
  minutes. The API's log says why, without the address. A run does not wait for the channel. When an approval still waits
  and its channel was not told within a minute, the page **Installation** names the tenant, and the tenant's own settings say
  so too. A channel that fails with no approval waiting shows nowhere.
- Another address holds from the next message on, without a restart. Without `CONSOLE_URL` the message has no link.

## Seeing the whole installation

The console has a page for whoever runs the platform, **Installation**: what every tenant has going now, how many runs
each had and how they ended over a day up to a year, the pools with their busiest tenant, the machines with tool servers and when each
was last heard, tenants being moved, chat channels that take no message, and events that could not be delivered. Nobody has it until you name a group of your sign-in
provider:

```
platform/settings.env    INSTALLATION_GROUP=platform-team
```

- **Whoever is in that group sees every tenant's name and numbers**, and nothing else of theirs: no run, no person, no
  name of a job, an agent or a model. *Con:* how busy each customer is can be a secret too. If a contract says so, leave
  the group out.
- **It is a group of its own.** One that gives a role in a tenant, as `acme:operator` does, would show every tenant to all
  who have that role, so the API does not start with it.
- **They need a tenant as well**, like everyone who signs in. For people who work for none of yours make up one with
  nothing in it: a second group `platform:staff` is enough. It gives them no role, and needs no line in `scopes.json`.

## Moving a tenant

From an installation that it shares with others to one of its own, or the other way: `move.sh` does both, as both are the same
software. The tenant is away while its data is copied, usually for minutes. The others on the shared installation notice nothing.

**Before.** You need the folders of both installations on the machine you release from, and Docker's access to both. In the
folder it goes to:

1. The tenant in `platform/scopes.json`, with all it may use where it is now, and its `tenants/<tenant>/` with the worker's
   settings and secrets.
2. Its secrets under the same names, in `platform/secrets/`. **No secret is ever copied for you.**
3. `platform/ca.pem` on each side with the other's certificate, if that is not from a public authority: calls are passed on.
4. The same release on both. If the content differs ([Content of your own](#get-a-release)), it holds the tenant's agents,
   jobs and skills from git, unchanged.
5. Its secret `installer` ([Tool servers](#tool-servers)), if the tenant has tool servers that are installed and it is not made for you.

**The steps.** Each can be done again, and says what stopped it:

```bash
release/move.sh plan   acme shared/ own/                       # what is not there yet. Changes nothing
release/move.sh pause  acme shared/ 30                         # nothing new starts; what is under way has 30 minutes to end
release/move.sh copy   acme shared/ own/                       # its data, compared row by row; its jobs are tried there
release/move.sh switch acme shared/ own/ https://acme.example.com
```

| | What the tenant sees | What happens |
|---|---|---|
| **plan** | nothing | names what is missing: a secret, a skill, a database, a tool server, a worker's setting. It refuses what cannot be put right later: another version of the database, a job's name that another tenant has |
| **pause** | the console says that the organization is being moved. Approvals can still be given and runs stopped, nothing else | schedules stop; senders of webhooks and calling agents are told to come back (503). **At the deadline the runs that are left are stopped**, and named: start them again afterwards |
| **copy** | the same | the data goes over encrypted, for a key that stays on the other side. Then the test of each admitted job that has one runs there, as a trial that writes nothing |
| **switch** | the console at the old address links to the new one | if anything changed since the copy, it refuses: copy again. Then the tenant works there, with its schedules as people had left them |

- **Until the switch, the way back is `move.sh resume acme shared/`**: the tenant goes on where it was. After it, the way back
  is another move.
- **Admissions stay valid** when the agents, jobs and names of keys are the same on both sides. Otherwise a manager admits the
  jobs again; `plan` and `copy` say which.
- Between the two halves of a switch the tenant works in neither place. If the second fails, the command says so: run it again.
- Tell the tenant's people the new address. If their sign-in differs there, so do their accounts: approvals and runs keep the names
  they were made with.

**Afterwards.** The old installation passes the tenant's webhooks and calls from other platforms on to the new one, so that their
senders have time to change the address. When they have:

1. Take the tenant out of the old folder, both `tenants/<tenant>/` and its entry in `platform/scopes.json`, and release. Its worker
   goes, and nothing is passed on any more.
2. `release/move.sh erase acme shared/` deletes the tenant's data there, and its namespace in Temporal. **There is no way back from
   this.** A list of what was deleted, table by table with the number of rows, stays in the database.

If the new installation is lost before that, the old one still has the data as it was at the switch:
`release/move.sh --at shared/ open acme --lost` makes the tenant work there again.

**What stays behind**, for you to see to:

- **Copies of the old database** hold the tenant for as long as you keep them (14 days unless you changed it), and those that you
  brought away.
- **Traces** of its runs, where you collect them.
- **What a tool server keeps in a database of its own** is not moved. At the old place the server is removed after the switch, but not
  what it kept.
- **Audit entries without a run from before 2026-12-25**, such as who changed a setting. They did not say whose they were, so they are
  neither moved nor deleted.
- Your sign-in provider's client, and the credentials that you made for the tenant.

**How long it takes** depends on the runs that are under way, and on the data. Measured with 20,000 runs and 400,000 entries of
their records and audit (150 MB, encrypted): 16 s to copy, 2 s to switch, 9 s to erase. The time grows evenly with the size. A pause
takes 15 s at least, to be sure that nothing is under way any more, and the jobs' tests take as long as their runs.

This is tried with every change (`deploy/hosts/move-test.mjs`): two installations on one machine each, a tenant that goes and
comes back, while the other's runs go on. A tool server's part and calls from other platforms are tried without the machines.

### When nobody has both folders

The two sides may have different operators. Then each runs the commands of its own side, and hands over the files in between:

```bash
release/move.sh --at <folder> <command> <tenant> [...]      # its files are in <folder>/moves, or where MOVES says
```

| In order | Side | `<command> <tenant> ...` | Reads | Writes |
|---|---|---|---|---|
| 1 | old | `survey acme` | | `acme.survey.json` |
| 2 | new | `plan acme` | `acme.survey.json` | |
| 3 | old | `pause acme 30` | | |
| 4 | new | `key acme` | | `acme.key.pub` |
| 5 | old | `export acme` | `acme.key.pub` | `acme.age` |
| 6 | new | `import acme` | `acme.age` | `acme.written.json` |
| 7 | new | `test acme 10` | | |
| 8 | old | `leave acme https://acme.example.com` | `acme.written.json` | |
| 9 | new | `open acme` | | |

- `acme.age` holds everything the tenant's agents read and wrote, encrypted with [age](https://age-encryption.org). Only the new
  side can open it: its key never leaves that machine. `acme.survey.json` names secrets, and holds none.
- On the old side, `open acme` ends a pause without a move. `open acme --lost` makes the tenant work there again although it had
  moved, for a new installation that is no more: what the tenant did there is lost with it.
- Where the platform does not run by `release.sh`, the same commands are in the API's image, to be run with the API's settings:
  `node --env-file=/app/api.env /app/move.mjs`. Without arguments it lists them. Each then also takes the folder of its files.

## Limits to know

- **Whoever may use Docker on a host can read its secrets.** They are files on volumes, for each container its own, and
  Docker's commands do not show them, except those a tool server was started with. But who controls Docker controls the host.
- **Between control hosts, and on port 8081, tokens travel over plain HTTP.** Those ports need a network of their own, or
  a firewall. On machines of your own, workers can use `https://…:8444` instead.
- **A worker host holds the credentials of all its tenants.** Give a tenant hosts of its own by naming it only there.
- **Each worker may use 768 MB** (`WORKER_MEMORY` in `workers/<host>.env`). A tenant has a worker on each of its hosts, busy or not:
  about 100 MB at rest and 320 MB with 100 runs under way (measured).
- **Limits per minute are counted by each API instance**, so three hosts let through up to three times as many. The limits on
  runs at work are exact.
