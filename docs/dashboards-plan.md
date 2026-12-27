# Dashboards: a tenant's and the installation's

Written 2026-12-27, from Luca's request of that day: "We need to implement dashboards too, by tenant/installation with
real/time historical data".

The four decisions at the end are made (Luca, 2026-12-27). Items marked [Unverified] are not confirmed. Each
iteration is its own branch from `main`, merged when CI is green.

| Iteration | Status |
|---|---|
| B1 Keep what a chart needs: when a run ended, its tokens, when an approval was asked for | built; "How" below says what was made simpler |
| B2 A tenant's dashboard | built: the console's page "Dashboard" ([user-guide.md](user-guide.md#seeing-how-it-goes-the-dashboard)) |
| B3 The installation's dashboard | built: the console's page "Installation" ([hosts.md](hosts.md#seeing-the-whole-installation)) |
| B4 The same numbers for a monitoring system of one's own, with a Grafana dashboard | |

## What there is today

No dashboard. The console lists runs one by one, and the platform measures two numbers for a monitoring system: the
runs at work of each pool, and the events that could not be delivered ([observability.md](observability.md#what-is-measured)).
The platform's database holds nearly all that a dashboard would show, for as long as it has run, since a run is never
deleted. Three things are missing:

| Missing | Why it matters | Where it can be found for the runs of the past |
|---|---|---|
| When a run **ended** | no duration, no "how long do people wait" | the last entry of the run's record |
| The **tokens** a run used, by model | they are inside the text of the run's record, too slow to add up | the same record |
| When an **approval was asked for** | no "how long do approvals wait" | the approval's entry in the run's record |

And no one may see more than one tenant: a person has one tenant, and every rule of the policy says so.

## What each dashboard shows

**A tenant's**, as a page of the console, "Dashboard":

- **Now**, changing by itself: runs at work, of how many the tenant may have; runs waiting for their turn; runs waiting for
  an approval or for a person's answer, and since when the oldest does.
- **Over time**, for the last 24 hours, 7, 30 or 90 days, or a year: runs by how they ended; how long they took (the
  median, and the time that 95 of 100 stay under); tokens by model; approvals asked for, refused, and how long they waited.
- **Which job, which agent**: a table with the same numbers for each, from which one opens its runs. The whole page can be
  narrowed to one job or agent.
- Trials and tests are left out, and can be shown instead: they cost tokens too.

**The installation's**, for whoever runs the platform:

- The same numbers for all tenants together, and a table with one line for each tenant.
- What only an installation has: each pool with its busiest tenant, the machines heard from and when last, events that
  could not be delivered, tenants being moved.
- **Names of tenants and numbers, nothing else**: no run, no requester, no name of a job or an agent. Whoever runs the
  platform for others does not read their work here. As built, models have no names here either: one made for a customer can
  say who they are.
- As built, the machines are those that have installed tool servers, as only their installers say anything to the API. A worker
  machine without any is not listed.

## How

**The numbers are read from the platform's own database, when asked for.** No service is added, and no totals are kept
beside the runs that could disagree with them. Measured here on Postgres 16 with 600,000 runs of one year, half of them of
one tenant (a warm cache, 16 cores, nothing else running, so a small machine will take longer):

| Question | 30 days | 90 days | A year |
|---|---|---|---|
| A tenant with 300,000 runs a year: runs by day and end | 9 ms | 28 ms | 150 ms |
| The same tenant: median and 95 % time, by agent | 10 ms | 34 ms | 181 ms |
| The same tenant: tokens by day and model | 20 ms | 29 ms | 79 ms |
| The whole installation: runs by day and tenant | 35 ms | 98 ms | not measured |

Totals by the hour, kept in a table of their own, would answer the year in 54 ms instead of 150. That is not worth a second
place for the truth; it is what to do if an installation has millions of runs.

As built, one answer has all of a dashboard: slots, totals, jobs, agents and models. For the tenant with 300,000 runs a year
it takes 3 ms for 24 hours, 55 ms for 30 days, 0.12 s for 90 days and 0.4 s for the year, on the same machine. All tenants together, 600,000 runs a year, take 40 ms, 90 ms, 0.2 s and 0.8 s.

- **What is kept in addition (B1).** `runs.ended_at`, set by the write that ends a run; `approvals.asked_at`; and a table
  `run_usage` with a line for each run and model: calls, tokens in, tokens out. It moves with a tenant and is erased with it.
- **A run's record is added up once, after it has ended** (`runs.counted`): every 10 seconds one instance of the API takes
  the runs that ended at least 30 seconds ago, 500 at a time, the newest first. The plan was to count each model's answer as
  it is recorded. This way there is one mechanism for four cases instead of one each: new runs, those of before this version,
  those that the version before ends during an upgrade, and those of a tenant that has moved here. The price: a run's tokens
  appear up to a minute after its end, and those of a run still going are not shown.
- **The runs of the past** come after the new ones, so an installation with many of them takes a while: some 180,000 runs an
  hour at most. Until all are done, the page says from when on its times and tokens are complete.
- **Real time.** The console already hears at once that a run or an approval of its tenant changed, and reads again: so does
  what the page says of now. The charts are read again every 10 seconds (each minute from 30 days on). The installation's page asks every 10 seconds, as those messages are a
  tenant's own.
- **Many people looking** cost one query: an API instance keeps an answer for 5 seconds.
- **Days are the reader's**: the browser says its time zone, and days with a change of the clock have 23 or 25 hours.
- **Charts are drawn by the console itself**, as SVG in its own colours for light and dark, each with a table of the same
  numbers for whoever does not see the chart. No chart library: the console has no React, which most of them want.

## Who may see it

- **A tenant's**: an action of its own in the policy, `dashboard/read`. Approvers, operators and tenant admins may read every
  run already, so they may read the numbers. Managers may not read runs, but they decide which jobs run, and
  see it too (decision 1).
- **The installation's**: an action `installation/read` on a new kind of resource, `Installation`, for people whom the
  identity provider puts in a group that the operator names (`INSTALLATION_GROUP`). Without that setting nobody has the page.
  It is the first rule that reaches over tenants, so it allows this one read and nothing else, and tests hold that every
  other action still refuses such a person another tenant's things.
- A person still belongs to exactly one tenant. Whoever runs the platform and works for none of its tenants gets one of
  their own, with nothing in it. Signing in without a tenant would touch every page and rule, for little.

## What was weighed

| Option | For | Against |
|---|---|---|
| **Pages of the console, from the platform's database** (proposed) | nothing to install; the same sign-in and policy; complete, as it is the record itself; the past is there from the first day | we draw the charts; no charts that a user puts together |
| Grafana over a metrics store, in every installation | charts and alarms ready made, any chart one likes | two more services that must each be a cluster, and memory on the cheapest machines; keeping tenants apart in it is a second system of access; numbers are lost while it is down, and begin on the day it is installed |
| Grafana reading the platform's database | ready made charts over complete numbers | a second way into the database, past the policy; a dashboard breaks when a table changes |
| Only metrics, for a monitoring system the operator has | very little to build | nothing for a tenant, nor for whoever has no such system |

The proposal keeps the second in reach: B4 gives the same numbers to a monitoring system, for those who have one, and is
where alarms belong.

**Not in it:** the machines' processor, memory and disks. The platform does not measure them, and what watches the
machines (the cloud, or the operator's monitoring) does it better.

## Decisions (Luca, 2026-12-27: all four as proposed)

1. **Do managers see their tenant's dashboard?** Yes. It has no content, and they answer for the jobs it counts.
   Against: they would learn how often agents run whose runs they may not open.
2. **Who sees the installation's?** A group named by the operator, and only numbers for each tenant. Against: such a
   person sees how busy each customer is, which a contract may rule out; then the setting stays empty.
3. **Tokens, or money too?** Tokens now. Prices differ by contract and change, so money needs a price list that
   somebody keeps up to date. It can be added later over the same numbers, for the past as well.
4. **B4 now or later?** Last, and only if somebody has a monitoring system to connect.
