import type { Run, RunId, TenantId } from "@agent-platform/contracts"
import { Effect } from "effect"
import { Forbidden } from "../domain/errors"
import { jobOfRun } from "../domain/run-ids"
import type { DefinitionStore, RunStore } from "../store/store"
import { ControllerTag, JobsTag, store } from "./core"

// The first report settles whose run it is, and a run's id can often be guessed (a schedule's says its job and the time):
// another tenant could otherwise take the id first, and with it the run's reports, record and kill. So the job the id
// names must not be another tenant's, and Temporal must have the run as this tenant's. Neither is enough: a worker can
// start any id on its own queue, or in its own namespace, and a job's id says nothing of a run that does not exist.
// `scope` is the credential's tenant; the development credential has none to hold it to.
const isOfAnother = Effect.fnUntraced(function*(run: { id: RunId; tenant: TenantId }) {
  const id = jobOfRun(run.id)
  if (id === undefined) return false
  // A job in git wins its id. One deleted since belongs to nobody, and its last runs are still reported.
  const job = (yield* JobsTag).find((j) => j.id === id) ??
    (yield* store((s: DefinitionStore) => s.getJobDefinition(id)))
  return job !== undefined && job.tenant !== run.tenant
})
export const requireRunOf = Effect.fnUntraced(function*(scope: string | undefined, run: Run) {
  if (scope !== undefined && (yield* store((s: RunStore) => s.getRun(run.id))) === undefined) {
    const controller = yield* ControllerTag
    if ((yield* isOfAnother(run)) || !(yield* controller.isRunOf(run.id, run.tenant))) {
      return yield* Effect.fail(new Forbidden())
    }
  }
})
