# Domain events (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

What happened, said once, for whoever wants to know: a run began or ended, an approval was asked for or decided.
Kept in an **outbox** with the write that made them, delivered at least once.

- **The facts.** `domain/events.ts`: `RunStarted`, `RunEnded`, `ApprovalRequested`, `ApprovalDecided`. Ids, statuses and
  amounts only, never a run's content (that is the run record's). `id` is derived from what happened
  (`run-ended:<run>`), so the same fact kept twice is one event. `eventsOfReport` decides, in one place, what a run
  report says happened; both adapters use it.
- **Kept with the write.** `OutboxStore` (in `Store`). In PostgreSQL the write and its events are one transaction
  (`outbox` table, migration 22); a write that did not take effect (a repeat, a refused report, a lost decision) makes
  no event. The memory adapter does the same in one step.
- **Delivered.** `service/outbox.ts` `deliverEvents(handlers)`: every 10 s the server hands each pending event to every
  `EventHandler` (`Deps.eventHandlers`, the log by default) and marks it delivered when all took it. A failure is
  counted and tried again at the next sweep, up to `MAX_DELIVERY_ATTEMPTS` (8); then it is left in the table (not
  offered again) and the log says so for a person.
- **A handler keeps the ids it has met.** Delivery is at least once: an event reaches a handler again when another
  handler failed on it, or the API stopped before marking it.
- **The console's live updates are not this.** `withChangeEvents` still tells the console a topic changed, as before
  (in memory, lost on restart, and a poll every 30 s covers it). Moving it onto events is possible later; it would
  make the console wait for a sweep, so it was left.
- **[Unverified] Several API instances.** Two sweeps may deliver one event twice (handlers are idempotent by id, so it
  is only repeated work), and `pendingEvents` does not lock rows. `docs/production-plan.md` (one sweeper at a time)
  covers it.
- **Cons.** There is one handler (the log). The first real consumer is expected to be a notifier for a chat channel.
  Events of other writes (jobs admitted, agents registered) are not made yet: add them where a consumer needs them,
  in the same transaction.
