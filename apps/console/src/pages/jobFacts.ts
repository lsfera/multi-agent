import type { JobView } from "@agent-platform/contracts"

const bytes = (n: number) => n % 1024 === 0 ? `${n / 1024} KiB` : `${n} bytes`

/**
 * What a job says that the console's form has no field for: a job in git may, and so may one that came with a pack.
 * Whoever admits it reads it here, and saving the job in the form keeps it.
 */
export const beyondTheForm = (j: JobView): ReadonlyArray<string> =>
  [
    j.ownDatabaseLogin === true && "uses only a database login bound to this job, never a shared one",
    j.schedule?.startPaused === true && "its schedule starts paused, until someone who may edit the job resumes it",
    j.push?.maxBodyBytes !== undefined && `an event is at most ${bytes(j.push.maxBodyBytes)}`,
    j.push?.maxStringLength !== undefined && `a text from an event is at most ${j.push.maxStringLength} characters`,
    j.a2a?.maxStringLength !== undefined && `a text from a call is at most ${j.a2a.maxStringLength} characters`
  ].filter((x) => typeof x === "string")
