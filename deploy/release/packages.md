| Package | What is inside | Where it runs |
|---|---|---|
| `release` | What you install from: `release.sh`, which installs and updates the platform, the commands for backups and for moving a tenant, the Compose files of each kind of machine, and `release.env`, which names every image by its digest. | nowhere: you unpack it on the computer you release from |
| `api` | The control API. It is what the console talks to: it checks every request against the policies, keeps the runs, approvals and audit trail in Postgres, and takes webhooks and calls from other agents. Also the command that moves a tenant to another installation. | control machines |
| `worker` | The program that runs the agents. It asks the model, checks each tool call against the policies, and makes the call. Each tenant has its own. | worker machines |
| `console` | The web console as a finished site, with the web server that hands it out: runs, approvals, jobs, agents, packs and settings. | control machines |
| `manual` | The user manual as a finished site, with a search and the web server that hands it out. The console links to it, and the gateway shows it under `/manual/`. | control machines |
| `gateway` | The one address in front of the API, the webhooks, the console and its manual (nginx). It takes HTTPS and says which requests go where. | control machines |
| `content` | What the platform reads from files: the tenants and their limits, agents, jobs and skills, and the catalogs of tool servers, databases, other agents and packs. In this repository's releases these are examples, most of them of a made-up tenant, `acme`. | control and worker machines |
| `installer` | Runs the tool servers that each tenant was granted, with the machine's own Docker. It also stops a tenant's worker while there is nothing for it to do. | worker machines |
| `operator` | The operator's own programs. They make the keys, certificates and passwords of an installation, give each tenant its place in Temporal, and keep settings and secrets in the database. | a control machine, while `release.sh` needs it |
| `address` | Keepalived, which holds the address that your control machines share, and moves it to another when one is lost. | control machines without a cloud's balancer |
| `database` | Postgres 16 with pgvector, together with Patroni and etcd, which keep a copy on each machine and choose the one that writes. | control machines with `CLUSTERS=on` |

These come from their own makers. A release names the exact version of each:

| Image | What it does | Where it runs |
|---|---|---|
| `dexidp/dex` | Gives out the tokens that a tool server asks its callers for. | worker machines |
| `pgvector/pgvector` | Postgres 16 with pgvector. | an installation on one machine |
| `temporalio/server` | Temporal, which keeps how far each run has come. | machines that keep the database |
| `temporalio/admin-tools` | Makes Temporal's tables, then ends. | machines that keep the database |
| `library/haproxy` | Leads to the copy of Postgres that writes, and to a Temporal that answers. | control machines with `CLUSTERS=on` |
