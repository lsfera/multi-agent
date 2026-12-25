# Deployment: scenarios, three clouds, and moving a tenant

Written 2026-12-24, from Luca's requests of that day:

- "at the moment we are only working on development mode and nodes. We need to have a deployment strategy for
  different scenario";
- "we should also address the case when a tenant need to move to a shared nothing installation and vice versa";
- "we need to have a plan to run our clusters on Google Cloud, azure, aws with and without k8s", and of the way
  without: "without swarm or k8s";
- "we need to accommodate our images on the cheapest services available considering the workloads are mainly i/o
  intensive".

A design, of which D1 and D3 are built. Decisions 5 and 6 at the end are taken, the others are open. Items marked [Unverified] are not confirmed. How each part
becomes a cluster, and the limits for tenants and jobs, are in [scaling-plan.md](scaling-plan.md); this plan says where those
clusters run and for whom.

| Iteration | Status |
|---|---|
| D1 A release that can be installed, on one machine | built 2026-12-24: [the release](hosts.md#get-a-release) and [one machine](hosts.md#one-machine) with its own Postgres, Temporal and backup, and [content by tenant](hosts.md#get-a-release) |
| D2 Own machines, three hosts (S3 to S5 of the scaling plan) | S3, S4 and the tool servers of S5 built ([hosts.md](hosts.md)); pools and workers on demand are left |
| D3 Moving a tenant, in both directions | built 2026-12-25: [the operator's guide](hosts.md#moving-a-tenant), and [what differs from the design](#built) |
| D4 Kubernetes: the chart, and tool servers on it | |
| D5 The first cloud, with and without Kubernetes | |
| D6 The other two clouds | |

## Where it stands

Only development runs today. Ready for more: sign-in with OIDC, a credential and a Temporal namespace for each tenant,
secrets from files, readiness and draining, the migration as a job, and images of every part. Missing:

- The platform's images are built in CI and pushed nowhere. Nothing names what makes up a release. *(Built since: D1.)*
- `stack.yml` runs them with development sign-in, development tokens and a development Temporal.
- There is nothing for any cloud, no chart, no backup, and no way to move a tenant. *(Built since: a backup, D1; a move, D3.)*

## Three questions make a deployment

An **installation** is one control plane and the worker planes that belong to it. Three answers describe any of them:

| Question | Answers |
|---|---|
| Who is on it? | **shared**: several tenants. **own**: one tenant, which shares nothing with another |
| What runs the containers? | Compose, on hosts that are all alike ([scaling-plan.md](scaling-plan.md)), or Kubernetes |
| Where? | own machines, AWS, Google Cloud, or Azure |

The images, the settings and the checks are the same for every answer. Only what is around them differs.

| Scenario | For | Containers | Postgres and Temporal | Survives the loss of |
|---|---|---|---|---|
| Development (today) | us | Compose | single stand-ins | nothing |
| One machine | a pilot | Compose, one host | one of each, with a backup | a container |
| Own machines | a company's own data centre | Compose, three hosts or more | our clusters (scaling plan) | a host |
| Cloud without Kubernetes | a customer who has none | Compose, on the cloud's groups of machines, in three zones | the cloud's Postgres; our Temporal, or Temporal Cloud | a zone |
| Cloud with Kubernetes | a customer who has it | the chart, on the cloud's Kubernetes | the same | a zone |

Each of them can be shared or own, except development.

## The three clouds

| Part | AWS | Google Cloud | Azure |
|---|---|---|---|
| With Kubernetes | EKS | GKE | AKS |
| Without: groups of machines | EC2 Auto Scaling group | managed instance group | Virtual Machine Scale Set |
| Postgres that survives a zone | RDS, Multi-AZ | Cloud SQL, regional | Database for PostgreSQL, zone-redundant |
| Temporal | ours, on that Postgres; or Temporal Cloud | the same | the same; Temporal Cloud there is [a preview](https://temporal.io/changelog/temporal-cloud-on-azure-is-in-public-preview) |
| Way in, and its certificate | Application Load Balancer | Application Load Balancer | Application Gateway |
| Secrets | Secrets Manager | Secret Manager | Key Vault |
| Images | ECR | Artifact Registry | Container Registry |
| Sign-in | the customer's, or Cognito | the customer's, or Identity Platform | Entra ID |
| Models inside the cloud | Bedrock | Vertex AI | Foundry |

So a cloud gives us what it is good at (the database, the way in, secrets, images, sign-in), and the containers are
ours. Four things in our code are not all ready for that:

- **Sign-in.** We read the tenant and the role from a claim named `groups`, as `<tenant>:<role>`. The clouds name or
  fill that claim differently [Unverified], so its name and the mapping must become settings.
- **Secrets.** No provider for a cloud's store. The first step needs none: we read secrets from files. Kubernetes
  hands them over so, and a machine fetches them from the cloud's store when it starts. A provider for each cloud
  comes when a customer asks.
- **Models.** No adapter for Bedrock, Vertex AI or Foundry, only Anthropic's own API and what speaks OpenAI's. A
  customer whose data may not leave its cloud needs one.
- **Tool servers.** The installer drives Docker on its own host, on every worker host (S5, built). Kubernetes
  needs a second driver (D4).

### Without Kubernetes: groups of machines

Each cloud keeps a group of identical machines running behind its load balancer. That is all the scaling plan's hosts
need. This is what their documentation says:

| What we need | AWS | Google Cloud | Azure |
|---|---|---|---|
| 150 s for a host's workers to finish | [an hour, or longer](https://docs.aws.amazon.com/autoscaling/ec2/userguide/lifecycle-hooks.html) | [up to 6 hours](https://docs.cloud.google.com/compute/docs/instances/graceful-shutdown-overview), off by default | [5 to 15 minutes](https://learn.microsoft.com/en-us/azure/virtual-machine-scale-sets/virtual-machine-scale-sets-terminate-notification) |
| A new release, a few machines at a time | [yes](https://docs.aws.amazon.com/autoscaling/ec2/userguide/instance-refresh-overview.html) | [yes](https://docs.cloud.google.com/compute/docs/instance-groups/rolling-out-updates-to-managed-instance-groups) | [yes](https://learn.microsoft.com/en-us/azure/virtual-machine-scale-sets/virtual-machine-scale-sets-upgrade-policy) |
| A machine that is not healthy is replaced | [yes](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-health-checks.html) | [Unverified] | [yes](https://learn.microsoft.com/en-us/azure/virtual-machine-scale-sets/virtual-machine-scale-sets-automatic-instance-repairs) |
| Grows by a number of ours | [Unverified] | [yes](https://docs.cloud.google.com/compute/docs/autoscaler/scaling-cloud-monitoring-metrics) | [Unverified] |

A machine starts from the cloud's plain image, fetches its secrets and the release's Compose file for its group, and
starts that. Nobody signs in to a machine: one that has to change is replaced. *Con:* patching means replacing
machines every month, and a new one takes minutes.

*Not taken:* each cloud's own container service, where there are no machines at all. It does not fit our worker plane
as it is, and each is a design of its own:

| What we need | AWS Fargate | Cloud Run | Azure Container Apps |
|---|---|---|---|
| 150 s for a worker to finish its calls | [120 s at most](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html) | [10 s](https://docs.cloud.google.com/run/docs/container-contract); up to 10 minutes is [a preview](https://cloud.google.com/blog/products/serverless/temporal-serverless-workers-on-cloud-run-worker-pools) | [600 s](https://azure-samples.github.io/java-on-aca/docs/10_lab_reliable_application/1001.html) |
| Temporal's servers reach each other one by one | [Unverified] | [Unverified] | no: [all traffic passes a proxy](https://learn.microsoft.com/en-us/azure/container-apps/connect-apps) |
| Tool servers with all our limits | no: [`no-new-privileges` cannot be set](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html) | [Unverified] | [Unverified] |

| One worker for a month (a quarter of a processor, 0.5 GB) | $7 | $31: [a whole processor is the least](https://docs.cloud.google.com/run/docs/configuring/workerpools/cpu) | $6 while idle, $20 while not |

On a shared machine the same worker costs about $2 (next section). The API and the console would fit, and could move
there later.

### The cheapest that fits

Our containers wait: for a model, a tool, a person. They use almost no processor (0.5% of one for an idle worker), but
they keep their memory while they wait. So **the price to compare is that of memory**, and the cheapest is a machine
whose processor is shared or small, with as many containers on it as fit in its memory. A container service sells each
container a processor of its own, which ours would not use.

List prices of 2026-12-24 in US dollars a month (730 hours), Northern Virginia for AWS and Azure and Iowa for Google
Cloud, with no commitment:

| A small installation: three hosts, one in each zone | AWS | Google Cloud | Azure |
|---|---|---|---|
| Three machines with 4 GB | `t4g.medium`, $74 | `e2-medium`, $73 | `B2pls_v2`, $74 |
| Postgres with a standby in another zone | `db.t4g.medium`, $94 | one processor and 3.75 GB, $99 | `D2ds_v5`, $260 |
| Load balancer | $16 | $18 | $18 |
| An address for each machine | $11 | $11 [Unverified] | $11 |
| **Together** | **$195** | **$201** | **$363** |

Not in it: disks, backups, traffic, what the load balancer charges by use, and the model's own bill, which will
probably be the largest.

- **Azure costs more for its database only.** Its small sizes [cannot have a
  standby](https://learn.microsoft.com/en-us/azure/postgresql/high-availability/concepts-high-availability). Our own
  Postgres cluster on the three hosts, the one built for own machines, would save most of it. *Con:* we then run the
  database there.
- **A pilot on one machine** with 4 GB costs about $28, its address included. *Con:* it survives no loss of the
  machine, only a restore.
- **What fits on it.** The control plane takes about 0.7 GB on each host with nothing to do, and a tenant's worker up
  to 0.3 GB, before its tool servers. So 4 GB carry some six tenants at work [Unverified: measured idle, summed].
- **ARM processors** where there is a choice. On AWS they cost 11% less than the same size with AMD's. Both kinds of
  image are built (D1).
- **Larger hosts:** from 16 GB on, AWS's machines with much memory are cheaper for each GB (`r7g`, $4.9) than the
  small ones (`t4g`, $6.1).
- **Shared processors have a limit.** A `t4g.medium` may use 40% of one processor on average; more is [charged, $0.04
  an hour for each](https://aws.amazon.com/ec2/instance-types/t4/). Workers stay far below. Temporal does not need to
  come near: a run took about 0.09 s of its database's processor, so a thousand runs an hour take 3% of one.
- **Machines that the cloud may take back** (Spot) are 49% cheaper on AWS for this size, but only 10% on Azure. The
  notice is [30 s on Azure](https://learn.microsoft.com/en-us/azure/architecture/guide/spot/spot-eviction) and [30 s
  on Google Cloud, or 120 on request](https://docs.cloud.google.com/compute/docs/instances/spot), and a worker needs
  up to 150. Calls cut short are made again and paid twice, and a write that cannot be repeated safely goes to a
  person. So: never for the control plane, and only for worker hosts above a pool's smallest number.
- **The way out to the internet:** an address on each machine, with nothing let in but the load balancer, costs $4.
  The cloud's shared way out (a NAT gateway) costs [$33 for each zone](https://aws.amazon.com/vpc/pricing/) on AWS and
  as much for one on Azure. *Con:* one wrong firewall rule opens a machine. A customer's rules may ask for the
  gateway.
- **Smaller hosting companies** may be cheaper still, and were not looked at. There the way for own machines applies,
  with our own Postgres cluster.
- **Workers that Temporal starts on demand** (on AWS Lambda or Cloud Run) are [a
  preview](https://docs.temporal.io/production-deployment/worker-deployments/serverless-workers), described for
  Temporal Cloud only, and have no tool server beside them. To look at again later.

Sources: the price lists that [AWS](https://aws.amazon.com/ec2/pricing/on-demand/) and
[Azure](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices) publish for
programs; for Google Cloud its pages for [Cloud Run](https://cloud.google.com/run/pricing),
[machines](https://cloud.google.com/products/compute/pricing/general-purpose), [load
balancers](https://cloud.google.com/vpc/network-pricing) and [Postgres](https://cloud.google.com/sql/pricing). Its
price for Postgres is that of another region, as Iowa's was not found.

### How a cloud is set up

**OpenTofu**, one folder for each cloud (`deploy/cloud/aws`, `google`, `azure`), each with a switch for Kubernetes or
machines. All give the same results: the address of the database, of the way in and of the registry, and where the
secrets are. What installs the platform on top reads only those, so it is not written three times. Chosen because one
language covers all three; each cloud's own would mean three.

## Shared, or own

| | Shared installation | Own installation |
|---|---|---|
| Control plane, database, Temporal | one for all; rows, namespaces and policy keep tenants apart | the tenant's |
| Workers and tool servers | each tenant's own, as today | the tenant's |
| Keys, credentials, signing keys | made by the operator, a set for each tenant | made there, and held nowhere else |
| Cloud account and network | one | the tenant's |
| Agents, skills and jobs from git | one content image, for all | a content image with the tenant's only |

An own installation is **the same software with one tenant in `scopes.json`**. There is no second mode in the code, so
nothing is tested only in one. What it still has in common with others is the release it runs, by digest.

**Content is split** (built 2026-12-24). A tenant's own agents, jobs and skills are in `tenants/<tenant>`, and only its worker
serves them. An image is built for an installation from what its tenants have: `TENANTS="northwind" deploy/release/push.sh`
([hosts.md](hosts.md#get-a-release)). An own installation then carries nothing of others.

## Moving a tenant

### What the code says about it

| Fact | So |
|---|---|
| 19 tables name their tenant; the audit and the run record belong to one through their run | a tenant's data can be picked out whole. Audit entries without a run named nobody; those written since D3 do |
| Append-only tables take new rows and refuse to delete | a tenant can be copied in, but not taken out (decision 5) |
| A definition is stored under the hash of its content | it has the same name on both sides, so admissions stay valid (tried) |
| A job's id is unique in an installation, not in a tenant | joining a shared one can meet a name that is taken |
| An event's run id comes from the job and the event | an event sent again after the move is known, and starts nothing |
| Secrets are encrypted with the installation's key, by name, not by tenant | they are not moved: the target is given its own |
| Between two servers of one's own, Temporal moves runs that are going only by [a replication it calls experimental](https://docs.temporal.io/self-hosted-guide/multi-cluster-replication) | runs must have ended before the move |

### The steps

One operator's command, `move.sh` (`tenant-move` in the design), with the same steps in both directions, as both sides are the
same software.

1. **Prepare the target**: the same release, the tenant in its `scopes.json`, its credentials, its secrets under the
   same names, its content, its tool servers.
2. **Plan**: reads both sides and writes nothing. It says what is missing or in the way: another release, a job id
   that is taken, a secret or a tool server that is not there, runs still open.
3. **Pause** at the source, a new state of a tenant. Nothing new starts: schedules stop, webhooks and A2A calls are
   told to come back later (503), the console is read-only but for approvals. Runs under way finish. Those still open
   at a deadline the operator sets are stopped, and listed.
4. **Export**: one file, encrypted for the target, with the number of rows and a hash for each table. It holds prompts
   and replies, and no secret.
5. **Import**, in one transaction. A tenant that comes back may find rows it left behind: those of the record must be
   the same, or the whole is refused; its agents, jobs and settings are replaced by the newer ones.
6. **Check**: the numbers and hashes again at the target, and the test of each job that has one.
7. **Switch**: the target starts, schedules included. The source passes the tenant's webhooks on to it for an agreed
   time, as their address changes, and sends people to the new console.
8. **Close** at the source: workers, tool servers, namespace, credentials and secrets are removed, and the data as
   decided.

Until step 7 the way back is to end the pause at the source. After it, the way back is another move.

| | To an own installation | Back to a shared one |
|---|---|---|
| Before | a new installation is made | the tenant is added, which today needs the API to restart: copies one at a time |
| Can be refused for | a content made without the tenant | a job id or the tenant's name taken by another |
| Afterwards | the tenant's rows in the shared database | the whole installation is taken down, once a backup is kept |

Not moved: traces (they stay where they were), and what a tool server keeps in a database of its own, which is the
operator's to copy. The time from pause to switch depends on the runs still open and on the data.

### Built

On 2026-12-25; how to use it is in [hosts.md](hosts.md#moving-a-tenant). What the design left open, or what turned out otherwise:

- **`move.mjs` in the API's image does each step on one side**, with that side's settings, and knows nothing of the other.
  `move.sh` runs it on the machines and carries the files. So the same steps serve a cloud, and two operators who do not let each
  other in. *Con:* one more program in that image, 7 MB.
- **A tenant has a state**, in a table of its own: paused, arriving, opening or moved. Every door asks for it: people, webhooks, calling
  agents, workers' reports, the installer and the schedules. So a new way to start a run must ask too, and a test goes through
  every route that changes something.
- **The file is encrypted with [age](https://age-encryption.org)**, for a key made on the target's machine for this one move. It is a new
  dependency (`age-encryption`), taken so that we have no cryptography of our own.
- **The switch compares the source with what was imported**, table by table, in the transaction that ends the tenant there. A
  change that got in between, such as one made by hand in the database, stops it.
- **Erasing is the one exception to append-only.** The database allows it only for a tenant that has moved, and only to that
  command; what went is listed in a table that nothing can change.
- **Calls are passed on until the tenant is out of the old folder**, instead of for a time given beforehand: the operator sees when the
  last sender has changed the address, and a date could pass unnoticed.
- **The way back after a switch is another move.** Only for a new installation that is lost there is `open --lost`.
- *Con:* a tool server's data, traces and copies of the database are left to the operator, as [hosts.md](hosts.md#moving-a-tenant)
  lists.

## Iterations

1. **D1, a release, on one machine.** Images for both kinds of processor pushed to GitHub's registry from `main` and
   signed, and one file that names them by digest with the version of the database. Smaller ones: the worker's carries
   Temporal's native part for five kinds of machine and needs one, 120 MB of its 765 too many; the content's carries
   all of Node to copy a few files. A production stack file: OIDC, a real Temporal that checks its callers, secrets as
   files, content by tenant, a nightly backup. In CI: installed from the pushed form, upgraded from the release
   before, and restored from its backup.
   *Built so far, 2026-12-24:* `deploy/release/push.sh`, which CI runs on `main` once every test has passed. The worker's
   image went from 761 to 592 MB and the content's from 381 to 14. CI installs each change from its pushed form on three
   machines, upgraded from the last release. An earlier release starts on a later one's database.
   *The other half* is described below, in [One machine](#one-machine).
2. **D2, own machines.** S3 to S5 of the scaling plan. Their stack file starts from D1's.
3. **D3, moving a tenant** (built, [above](#built)). Two installations in containers, real Postgres and Temporal. A tenant with an agent, a
   job, a schedule, a webhook, a tool server and an open approval goes to its own, works there, and comes back. The
   other tenant notices nothing. Broken on purpose: the import cut midway, a job id taken, another release, a row
   changed in the file.
4. **D4, Kubernetes.** The chart (P4 and P5 of [production-plan.md](production-plan.md)) and the installer's driver
   for it, with the checks of confined servers run there. In CI on a small cluster of its own: a host is lost while
   runs are under way, as in D2.
5. **D5, the first cloud**, both ways, from nothing to a run and back to nothing by one command. The same test: the
   machines of a zone are taken away. A tenant is moved from one way to the other.
6. **D6, the other two.**

D1 to D4 need no cloud account: everything runs in containers. D5 and D6 need one for each cloud, with a budget;
without it only the form of the files can be checked.

**One order for both plans:** S1 and S2 (limits, several workers), D1, S3 and S4 (the clusters), D3, S5, D4, D5, D6.
S6 (telemetry) when the first cloud says what it offers. Moving a tenant comes before Kubernetes, as it needs two
installations and no more.

## One machine

The second half of D1, built on 2026-12-24; how to use it is in [hosts.md](hosts.md#one-machine). It is the hosts' way
(`deploy/hosts`) with one host, so nothing is learned or tested twice.

**Settings as files.** They were environment variables, which whoever may use Docker on a host can read, and a container
had no way to get a file: not a renewed credential without a restart, not a private authority's certificate for Temporal,
without which sign-in through OIDC does not start on a Temporal of one's own. Now `release.sh` puts each container's settings
on a volume of its own, on several hosts too: one file that Node reads when it starts, and one for each secret, read again
while it runs. *Con:* they are on the host's disk, for root to read, and whoever has the folder has everything.

**`base.yml`: Postgres and Temporal, one of each.** Temporal is the real server, on a database of its own in the same
Postgres, over TLS and checking its callers, with 512 shards, as that number can never be changed. They have no port open to
the outside, and no way out.

**`operator`, one more image**, for a machine that has neither this repository nor Node. `release.sh` has it make what
nobody should think up: passwords, the workers' credentials, the authority and Temporal's certificate, the signing key and
the tenants' credentials. The design had a separate `init` for that, which asked questions. Made at each release instead, a
new tenant and a credential near its end need no step of their own. *Con:* a credential lasts a year, so an installation
that nobody touches for a year stops.

**A backup each night** of both databases, kept for 14 days on a volume; `backup.sh` brings one away, and
`release.sh --restore` starts an empty machine from it. *Con:* up to a day of the record is lost, and a write made since the
copy is made again.

**An alarm when the copies stop** (built 2026-12-25): a message to one address, `ALERT_URL`. What makes the copies reads the
whole database, so it stays without a network, and a container of its own that sees only the newest copy's name tells people.
*Con:* it is on the same machine, so it is silent when the machine is off. A service that expects a sign of life each day
would notice that too, but it is one more thing to have; `/readyz`, asked from elsewhere, covers it without one. Alarms for
the rest are S6.

**Measured** in the test, images already pulled: from nothing in about 20 s, a release without a change in 8 s, a restore in
26 s.

**Content by tenant.** One folder holds all that is a tenant's, rather than a folder for it in each of `agents`, `jobs` and
`skills`, so that it is reviewed, handed over or moved as one thing. What can be shared stays where it was. Databases, peers
and shared skills were given to tenants by name in `scopes.json` already, so the same lists say what a release for some
tenants holds. The examples became the made-up tenant `acme`'s, so another tenant's worker no longer looks at them. *Con:*
packs, the catalog of MCP servers and the common agents go to everyone, so nothing of one customer's may be put there, and
nothing but the review checks that.

## Decisions for Luca

1. **In a cloud without Kubernetes: groups of machines, or the cloud's container service?** Recommended: groups of
   machines: one design for all three clouds and own machines, and the cheapest for work that mostly waits. *Con:*
   machines to patch and replace.
2. **Which cloud first, and which way first?** The cloud: that of the first customer. The design prefers none; a small
   installation costs about the same on AWS and Google Cloud, and more on Azure. The way: without Kubernetes, as it is
   the same as D2. *Con:* if the first customer has Kubernetes, D4 comes before S3.
3. **Temporal in a cloud: ours, or Temporal Cloud?** Recommended: ours, on the cloud's Postgres, as an own
   installation must share nothing; Temporal Cloud as an option for shared ones. *Con:* we run it and keep it up to
   date.
4. **Whose account is an own installation in?** Recommended: build it for the customer's. Ours is then the easier
   case. *Con:* we work with the rights they give us, and upgrades need their agreement.
5. **What happens to a moved tenant's data at the source?** *Accepted by Luca on 2026-12-25.* Recommended: deleted after an agreed time, by a command of
   its own that keeps a list of what went. Leaving prompts and replies in a shared database is what such a customer
   wants to avoid. *Con:* the audit and the run record are append-only today, and this would be the one exception.
6. **Runs still open when a tenant moves: wait, or stop?** *Accepted by Luca on 2026-12-25.* Recommended: wait until a deadline, then stop them and list
   them. *Con:* a run that waits for an approval may have to be started again.

## Not in this plan

- One installation over several regions, or over several clouds.
- A control plane of ours with the worker plane in the customer's network. The design allows it, as a worker only
  calls out (the API, Temporal, its tools). The installer's credential is one for each tenant since S5.
- What a model costs, and who is on call.
