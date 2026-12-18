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
- **Delivered.** `service/outbox.ts` `deliverEvents(handlers)`: every 10 s the server hands each pending event to the
  `EventHandler`s (`Deps.eventHandlers`, the log by default) that have not taken it, and the store remembers who did
  (`taken_by`), so a retry goes only to the others. The event is delivered when all have. A failure is counted against
  the event and tried again at the next sweep, up to `MAX_DELIVERY_ATTEMPTS` (8); then it is parked in the table (not
  offered again), and the log says so as an error. Events of one run stay in order: after one fails, the later ones of
  that run wait for the next sweep. A row that no longer reads as an event (its schema changed) is parked and logged,
  and the rest go on. Delivered events are removed after a week; parked ones stay until a person looks (there is no tool for it yet).
- **A handler keeps the ids it has met.** Delivery is at least once: an event reaches a handler again if the API stopped
  between the handler taking it and the store hearing so.
- **The console's live updates are not this.** `withChangeEvents` still tells the console a topic changed, as before
  (in memory, lost on restart, and a poll every 30 s covers it). Moving it onto events is possible later; it would
  make the console wait for a sweep, so it was left.
- **[Unverified] Several API instances.** Two sweeps may deliver one event twice (handlers are idempotent by id, so it
  is only repeated work), and `pendingEvents` does not lock rows. `docs/production-plan.md` (one sweeper at a time)
  covers it.
- **Cons.** There is one handler (the log). An approval first reported already decided makes both events. The first real consumer is expected to be a notifier for a chat channel.
  Events of other writes (jobs admitted, agents registered) are not made yet: add them where a consumer needs them,
  in the same transaction.
