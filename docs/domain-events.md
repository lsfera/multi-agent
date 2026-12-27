# Domain events (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

What happened, said once, for whoever wants to know: a run began or ended, an approval was asked for or decided.
Kept in an **outbox** with the write that made them, delivered at least once.

- **The facts.** `domain/events.ts`: `RunStarted` (it is on record; it may still wait for its turn), `TurnGranted` (a
  run that waited may begin, [jobs.md](jobs.md#how-many-runs-at-once)), `RunEnded`, `ApprovalRequested`,
  `ApprovalDecided`. Ids, statuses and amounts only, never a run's content (that is the run record's). `id` is derived
  from what happened (`run-ended:<run>`), so the same fact kept twice is one event. `eventsOfReport` decides, in one
  place, what a run report says happened; both adapters use it.
- **Kept with the write.** `OutboxStore` (in `Store`). In PostgreSQL the write and its events are one transaction
  (`outbox` table, migration 22); a write that did not take effect (a repeat, a refused report, a lost decision) makes
  no event. The memory adapter does the same in one step.
- **Delivered.** `service/outbox.ts` `deliverEvents(handlers)`: the dispatcher (below) hands each pending event to the
  `EventHandler`s (`Deps.eventHandlers`, the log by default, and always `turnHandler`, which signals a run that its
  turn has come) that have not taken it, and the store remembers who did
  (`taken_by`), so a retry goes only to the others. The event is delivered when all have. A failure is counted against
  the event and tried again after a wait, up to `MAX_DELIVERY_ATTEMPTS` (8); then it is parked: the log says so as an
  error, a gauge counts it, and it is tried again every 10 minutes only (`PARKED_RETRY_MS`). Events of one run stay in order: after one fails, the later ones of
  that run wait for the next sweep. A row that does not read as an event (its schema changed) is parked and logged,
  and the rest go on. Delivered events are removed after a week; parked ones stay until they are delivered, or until a
  person gives them up.
- **A handler keeps the ids it has met.** Delivery is at least once: an event reaches a handler again if the API stopped
  between the handler taking it and the store hearing so.
- **The console's live updates are not this.** `withChangeEvents` still tells the console a topic changed, as before
  (in memory, lost on restart, and a poll every 30 s covers it). Moving it onto events is possible later; it would
  make the console wait for a sweep, so it was left.
- **Several API instances.** One delivers at a time: a round holds the lock `sweep:delivering events`
  (`Store.withLockIfFree`), and the others leave it to the one that has it. When that one stops, another has the lock at
  its next try, and an event may then reach a handler again.
- **Cons.** There are two handlers: the log, and the one that tells a run its turn has come. A turn that could not be
  told is not lost: the run asks by itself. An approval first reported already decided makes both events. The chat
  channel that is told of an approval (`service/notices.ts`) is not a third: handlers take events one after another, so a
  channel that hangs would hold up what tells a run of its turn. It reads what waits from the approvals themselves
  (`told_at`), which also leaves out one that was answered meanwhile. Events of other writes (jobs admitted, agents
  registered) are not made yet: add them where a consumer needs them, in the same transaction.

## Reliability, the outbox and the options

### What is guaranteed, and what is not
| Property | Holds? | How |
| --- | --- | --- |
| A write and its events are kept together or not at all | Yes (PostgreSQL, one transaction; memory, one step) | `PostgresStore` writes the `outbox` rows in the write's transaction; a test cuts the table away and shows the write fails too |
| A write that did not take effect makes no event | Yes | the events are made only on the branch where the write returned a row; the same fact has the same id (`ON CONFLICT (id) DO NOTHING`) |
| An event is delivered | At least once | pending until every handler took it; retried up to `MAX_DELIVERY_ATTEMPTS`, then parked and retried every 10 minutes |
| A handler is sent an event it already took | Only if the API stopped between the handler taking it and the store hearing so | `taken_by` is written after each handler returns; handlers keep the ids they have met |
| Order | Per run: a run's later events stay behind one that is waiting or parked (so a parked event holds that run's later ones until it is delivered or given up); not across runs or tenants | the store's query holds them back; `seq` orders the rest |
| Exactly once | No | it would need the handler to join the store's transaction; a handler must be idempotent by `event.id` |
| An event is never lost to a crash of the API | Yes | the row is durable before anything is nudged |
| An event is never lost to a handler that stays down | Not lost: parked after 8 tries, delivered once the handler is back | parked rows stay in the table, are logged as an error and counted, and are tried every 10 minutes |

### How a nudge and the timer fit
The outbox is the record. Nothing else is: the nudge (`edge/wake.ts`) only makes the dispatcher look now instead of
later.

- A write that took effect and may have kept an event (a run reported, an approval asked or decided) nudges the
  dispatcher after it committed. The dispatcher runs a round: events to the handlers that have not taken them.
- A nudge holds one place: any number of them while a round is running make one more round, never a queue. Rounds are
  also at least 250 ms apart, so a run that reports often is a few rounds a second at most, not one per report.
- The dispatcher also runs once at start (what a crash left) and at least every **10 s**. The timer finds what no nudge
  announced: another API instance wrote, a delivery waits for its back-off, a nudge was lost to a restart.
- **A failure waits before it is tried again**: after its n-th failure an event is not offered for n x 10 s
  (`RETRY_STEP_MS`), whatever nudges arrive. A handler that is down is called again after 10 s, 20 s, 30 s and so on,
  and the event is parked at the 8th failure, after about five minutes (10 + 20 + ... + 70 s) of the handler being down.
- **A parked event is tried again every 10 minutes**, as what parked it may be over with nobody to say so: Temporal is
  back, or an upgrade is, in which the API before knew nothing of a new kind of event. Parked events come after all
  others, and once one of them fails the rest wait for the next round, so they hold new events up by one try at most. [An earlier version counted a failure per nudge, so
  a busy API could have parked an event within seconds of a handler hiccup.]
- **Decisions are not on the nudge.** The request that decides an approval tells the run itself; the timer sweep (10 s)
  is for one that could not (Temporal down). A nudge would only make the sweep do the request's work a second time.
  The audit entries both write are atomic (`AuditStore.appendAuditOnce`: one writer per run and step, by an advisory
  lock in PostgreSQL; an entry is the same by run, step, time and words), so the two could not leave a duplicate entry now; the sweep stays a timer because a nudge buys
  nothing there.
- Removing delivered events (after a week) is its own timer, every minute, not part of each round.
- Closing runs that lost their workflow (`reconcileRuns`) stays a timer, every minute: what it finds is an absence, and
  nothing writes when a report does not come.

### What fails, and what happens
| Failure | Effect | Recovery |
| --- | --- | --- |
| The API stops after the commit, before delivery | nothing lost: the rows are pending | the first round at start delivers them |
| The API stops after a handler took an event, before the store heard | that handler may be sent it again | the handler is idempotent by `event.id` |
| A handler fails or times out (10 s) | the event is counted, other handlers still get it, later events of that run wait | after the back-off (n x 10 s) the next round retries only the handlers that did not take it; at 8 it is parked and logged, and tried again every 10 minutes |
| A handler is slow | the round waits for it (rounds are sequential) | the timeout bounds one call; a slow handler delays everything behind it. [Unverified at volume] |
| A nudge is lost (restart, a lost NOTIFY) | delivery waits for the timer | at most 10 s |
| Another instance wrote | it sends one NOTIFY for a burst of writes (`ChangeBus.nudge`), and every instance nudges its own dispatcher; the round runs on the one that holds the `sweep:delivering events` lock this tick (a holder that is mid-round hears the NOTIFY too, and rounds again) | milliseconds; at most 10 s if the NOTIFY is lost |
| A round is slow (a handler near its 10 s timeout) | decisions are not held up (their own timer); events behind it wait | a slow handler delays other events, not decisions |
| A stored event does not read as an event | that row is parked and logged; the others go on | in an upgrade, the newer API reads it within 10 minutes; one whose schema changed under it, a person fixes or gives up |
| Postgres is unavailable | the write fails, so no event is made; a round fails and is logged | the next round |
| One of several API instances stops in the middle of a round | its lock goes with its connection; an event may reach one handler twice | another instance runs the next round; handlers are idempotent by id |
| The table grows | delivered rows are removed after a week; parked rows stay | a person; `agent_platform.events.parked` counts them ([observability.md](observability.md#what-is-measured)) |

### Looking at parked events
The log of the API says which handler failed on which event. Mend that, and the events are delivered within 10 minutes
and the gauge goes back to 0: nothing is left to do by hand. Statements for the rest (there is no console page or command):
```sql
-- parked: tried `MAX_DELIVERY_ATTEMPTS` times and not delivered
SELECT seq, id, tenant, attempts, taken_by, created_at FROM outbox WHERE delivered_at IS NULL AND attempts >= 8 ORDER BY seq;
-- try one again now
UPDATE outbox SET attempts = 0 WHERE id = '<event id>';
-- give one up that can never be delivered: no handler hears of it, and the later events of its run go on
UPDATE outbox SET delivered_at = now() WHERE id = '<event id>';
```

### The handler's contract
- Idempotent by `event.id`: it may be sent an event again.
- Fail by failing the Effect; do not swallow errors, or the event counts as taken.
- Do not rely on order across runs, and finish within 10 s.
- It sees ids, statuses and amounts only. Anything more it reads through the API like any user, with Cedar deciding.

### Options for waking and moving events
| Option | What it is | For | Against |
| --- | --- | --- | --- |
| Polling sweeps (before) | a timer asks the store every 10 s | simplest, no state | up to 10 s late; polls when nothing happens |
| **In-process nudge + timer (in place)** | a write that took effect nudges the dispatcher (rounds 250 ms apart at most); the timer is the safety net | milliseconds, no new infrastructure, testable without Docker | a nudge reaches only the process that wrote; others wait for the timer |
| **`LISTEN/NOTIFY` (in place, with `DATABASE_URL`)** | whoever wrote sends one `NOTIFY` for a burst of writes, each instance `LISTEN`s and nudges its dispatcher | works across instances; the same mechanism as the console's live updates | needs a direct connection (not a transaction-mode pooler), reconnect handling; a notification lost while disconnected is caught only by the timer |
| WAL (logical decoding, Debezium) | a replication slot streams committed inserts of `outbox` | no polling, durable position, ordered, sees every instance | `wal_level=logical`, a replication role and slot per consumer; a stuck consumer makes Postgres keep WAL without limit (set `max_slot_wal_keep_size`); one active reader per slot; retries and per-handler state still need the table; a new client dependency. Worth it only to feed outside systems (Kafka, analytics) |
| A cloud queue or bus (SQS, Service Bus, Pub/Sub, EventBridge) | a relay moves outbox rows to a managed queue; handlers consume there | cloud-native, scales and retries per consumer, fan-out outside the API | a relay to run (the same dispatcher), a second place for the truth, cost; it still needs the outbox (the write and the publish cannot be one transaction) |
| Effect `Stream` of events | handlers subscribe to an in-memory stream with backpressure | the cleanest model for several consumers | in-memory only: needs the outbox under it for durability; a rewrite of delivery for little until there are several real handlers |

The choice moves in this order as needs grow: nudge, timer and `LISTEN/NOTIFY` (now) → a relay to a cloud queue or WAL
tailing (a consumer outside the API). Each step changes only what wakes or
moves the dispatcher; the table, the events and the handler contract stay.
