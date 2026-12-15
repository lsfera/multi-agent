import type { JobGrants, JobView, Role, User } from "@agent-platform/control-api/types"
import { roleNames } from "@agent-platform/control-api/types"
import { type ReactNode, useState } from "react"
import { api } from "../api"
import { formatRoute, openRun } from "../route"
import { short } from "../short"
import { exact } from "../time"
import { ConfirmButton, Loading, RunLink } from "../ui"
import { usePoll } from "../usePoll"
import { Badge } from "./ApproverView"
import { NewJobForm } from "./NewJobForm"

const when = (iso?: string) => (iso ? exact(iso) : "none")
const trigger = (j: JobView) =>
  [
    j.manual ? "manual" : undefined,
    j.push
      ? `${
        j.push.format === "stripe" ? "Stripe webhook" : "webhook"
      } ${j.push.eventType} at /hooks/${j.id} (max ${j.push.ratePerMinute}/min, ${j.push.maxConcurrent} at once; every write waits for a human)`
      : undefined,
    j.schedule
      ? (j.schedule.cron ? `cron ${j.schedule.cron} (${j.schedule.timezone})` : `every ${j.schedule.every}`)
      : undefined
  ].filter(Boolean).join(" + ")
const STATUS_TEXT = { admitted: "admitted", not_admitted: "not admitted", stale: "changed since admitted" } as const

const TEST_TEXT = {
  running: "running",
  pass: "passed",
  fail: "failed",
  would_write: "stopped before a change"
} as const

export function JobsView({ user }: { user: User }) {
  const jobs = usePoll(api.jobs, ["jobs", "integrations", "agents"])
  const [adding, setAdding] = useState(false)
  return (
    <section>
      <h2>Jobs</h2>
      <p className="muted">
        A job is a workflow defined in git or made here by a tenant administrator. It enters the catalog when a manager
        admits it and assigns who may view, edit and run it. Runs are then authorized by those assignments; writes
        inside a run still need a human approval wherever policy says so.
      </p>
      {jobs.error && <p className="error">{jobs.error}</p>}
      {!jobs.data && !jobs.error && <Loading />}
      {jobs.data?.length === 0 && (
        <p className="muted">
          No jobs are visible to you. {user.roles.includes("tenant_admin")
            ? "Make one for an agent below."
            : "A job appears here once a manager has admitted it and let one of your roles view it."}
        </p>
      )}
      {jobs.data?.map((j) => (
        <JobCard
          key={j.id}
          job={j}
          user={user}
          onChanged={() => void jobs.refresh()}
        />
      ))}
      {user.roles.includes("tenant_admin") && !adding && (
        <button className="primary" onClick={() => setAdding(true)}>New job</button>
      )}
      {adding && (
        <NewJobForm
          onClose={() => {
            setAdding(false)
            void jobs.refresh()
          }}
        />
      )}
    </section>
  )
}

function JobCard({ job, user, onChanged }: { job: JobView; user: User; onChanged: () => void }) {
  const [message, setMessage] = useState<ReactNode>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [changing, setChanging] = useState(false)
  const act = async (f: () => Promise<ReactNode>) => {
    setBusy(true)
    try {
      setMessage(await f())
      setFailed(false)
      onChanged()
    } catch (e) {
      setMessage((e as Error).message)
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const s = job.schedule
  const { status, grants } = job.admission
  const admitted = status === "admitted"
  const isManager = user.roles.includes("manager")
  const has = (...r: Role[]) => r.some((x) => user.roles.includes(x))
  const tested = job.releaseTest
  if (changing) {
    return (
      <NewJobForm
        initial={job}
        onClose={() => {
          setChanging(false)
          onChanged()
        }}
      />
    )
  }
  return (
    <div className="card" aria-label={`job ${job.id}`}>
      <div>
        <strong>{job.name}</strong> <span className="muted">{job.id} · agent {job.agentId}</span>{" "}
        <span className={`badge badge-${admitted ? "approved" : "pending"}`}>{STATUS_TEXT[status]}</span>
      </div>
      {job.description && <div className="muted">{job.description}</div>}
      <dl>
        <div>
          <dt>Trigger</dt>
          <dd>{trigger(job)}</dd>
        </div>
        <div>
          <dt>Input</dt>
          <dd className="wrap">{Object.entries(job.input).map(([k, v]) => `${k}: ${v}`).join("\n") || "none"}</dd>
        </div>
        {job.agent && (
          <div>
            <dt>Agent may call</dt>
            <dd>{job.agent.tools.join(", ")}</dd>
          </div>
        )}
        {job.agent?.instructions && (
          <div>
            <dt>Instructions</dt>
            <dd className="wrap">{job.agent.instructions}</dd>
          </div>
        )}
        {job.test && (
          <div>
            <dt>Test: the answer holds</dt>
            <dd className="wrap">{Object.entries(job.test.expect).map(([k, v]) => `${k}: ${v}`).join("\n")}</dd>
          </div>
        )}
        {job.test && (
          <div>
            <dt>Test of this release</dt>
            <dd>
              {tested
                ? (
                  <>
                    <Badge text={tested.result} /> {TEST_TEXT[tested.result]} · by {tested.by} {when(tested.at)} ·{" "}
                    <RunLink id={tested.runId}>open the run</RunLink>
                    {(tested.problems ?? []).map((p) => <div key={p} className="muted">{p}</div>)}
                  </>
                )
                : "not tested yet"}
            </dd>
          </div>
        )}
        {job.keptTests && (
          <div>
            <dt>Tests of {job.agentId}</dt>
            <dd>
              {job.keptTests.tests.map((t) => (
                <div key={t.id}>
                  {t.passed + t.failed > 0 && <Badge text={t.failed === 0 ? "pass" : "fail"} />} {t.name}{" "}
                  <span className="muted">
                    {t.passed + t.failed === 0 && t.running === 0
                      ? "not run against this release"
                      : `passed ${t.passed} of ${t.passed + t.failed}`}
                    {t.running > 0 ? ` · ${t.running} running` : ""}
                  </span>
                </div>
              ))}
            </dd>
          </div>
        )}
        {!admitted && (
          <div>
            <dt>Release</dt>
            <dd>{short(job.release)} · not admitted</dd>
          </div>
        )}
        {s && admitted && (
          <div>
            <dt>Schedule</dt>
            <dd>
              {s.paused ? "paused" : "active"} · overlap {s.overlap} · next {when(s.nextRuns?.[0])} · last{" "}
              {when(s.lastRunAt)}
            </dd>
          </div>
        )}
        {s && !admitted && (
          <div>
            <dt>Schedule</dt>
            <dd>not running until a manager admits this job</dd>
          </div>
        )}
        {admitted && (job.admission.waivedTools?.length ?? 0) > 0 && (
          <div>
            <dt>Approval waived</dt>
            <dd>
              {job.admission.waivedTools!.join(", ")} (scheduled runs only; runs started by hand still ask a human)
            </dd>
          </div>
        )}
        {admitted && job.admission.versions && (
          <div>
            <dt>Admitted versions</dt>
            <dd>
              {[
                ...(job.admission.versions.release ? [["release", job.admission.versions.release]] : []),
                ["job", job.admission.versions.job],
                ...(job.admission.versions.agent ? [["agent", job.admission.versions.agent]] : []),
                ...Object.entries(job.admission.versions.integrations ?? {})
              ].map(([name, hash]) => `${name} ${short(hash!)}`).join(" · ")}
            </dd>
          </div>
        )}
        {grants && admitted && (
          <div>
            <dt>Assignments</dt>
            <dd>
              view: {grants.view.join(", ") || "-"} · edit: {grants.edit.join(", ") || "-"} · run:{" "}
              {grants.run.join(", ") || "-"} · admitted by {job.admission.approvedBy}
            </dd>
          </div>
        )}
      </dl>
      {status === "stale" && (
        <p className="error">
          Something changed after it was admitted: the job, its agent, the keys it uses or an API it reads. It is out of
          the catalog until a manager admits it again.
        </p>
      )}
      <div className="row">
        {admitted && job.manual && has(...(grants?.run ?? [])) && (
          job.chat
            ? <a className="button primary" href={formatRoute({ view: "chat", job: job.id })}>Open in chat</a>
            : (
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    // The run's page is where to watch it; Back returns here.
                    openRun((await api.runJob(job.id)).runId)
                    return undefined
                  })}
              >
                Run now
              </button>
            )
        )}
        {admitted && s && has(...(grants?.edit ?? [])) && (
          <button
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api.pauseJob(job.id, !s.paused)
                return s.paused ? "Resumed." : "Paused."
              })}
          >
            {s.paused ? "Resume schedule" : "Pause schedule"}
          </button>
        )}
        {job.canTest && (
          <button
            disabled={busy || tested?.result === "running"}
            onClick={() =>
              void act(async () => {
                const { runId } = await api.testRelease(job.id)
                return (
                  <>
                    Testing this release in <RunLink id={runId} />.
                  </>
                )
              })}
          >
            {tested ? "Test again" : "Test this release"}
          </button>
        )}
        {job.keptTests?.canRun && (
          <button
            disabled={busy || job.keptTests.tests.some((t) => t.running > 0)}
            onClick={() =>
              void act(async () =>
                `Started ${(await api.runTests(job.agentId, { times: 3 })).runIds.length} test runs.`
              )}
          >
            Run the agent's tests
          </button>
        )}
        {isManager && (
          <button onClick={() => setEditing(!editing)}>{admitted ? "Change assignments" : "Admit to catalog"}</button>
        )}
        {job.canEdit && <button onClick={() => setChanging(true)}>Edit job</button>}
        {isManager && status !== "not_admitted" && (
          <ConfirmButton
            label="Remove from catalog"
            confirm="Click again to remove it from the catalog"
            onConfirm={() =>
              act(async () => {
                await api.revokeJob(job.id)
                return "Removed from the catalog."
              })}
          />
        )}
        {job.origin === "console" && has("tenant_admin") && (
          <ConfirmButton
            label="Delete job"
            confirm="Click again to delete this job"
            onConfirm={() =>
              act(async () => {
                await api.deleteJob(job.id)
                return "Deleted."
              })}
          />
        )}
      </div>
      {editing && isManager && job.test && tested?.result !== "pass" && (
        <p className="error">
          {tested ? "The latest test of this release did not pass." : "This release has not been tested."}{" "}
          You may still admit it.
        </p>
      )}
      {editing && isManager && job.keptTests?.tests.some((t) => t.failed > 0 || t.passed === 0) && (
        <p className="error">
          Not every test of {job.agentId} has passed against this release. You may still admit it.
        </p>
      )}
      {editing && isManager && (
        <AdmitForm
          release={job.release}
          initial={grants}
          writeTools={job.writeTools}
          waived={job.admission.waivedTools ?? []}
          onSave={(g) =>
            act(async () => {
              await api.admitJob(job.id, g)
              setEditing(false)
              return "Admitted."
            })}
        />
      )}
      {message && <p className={failed ? "error" : "muted"} role={failed ? "alert" : "status"}>{message}</p>}
    </div>
  )
}

const ASSIGNABLE: Role[] = roleNames.filter((r) => r !== "manager")

function AdmitForm(
  { release, initial, writeTools, waived: initialWaived, onSave }: {
    release: string
    initial?: JobGrants
    writeTools: string[]
    waived: string[]
    onSave: (g: JobGrants & { release: string; waiveApproval: string[] }) => Promise<void>
  }
) {
  // The release as it was when the form was opened: a change while it is open is refused, not admitted unread.
  const [seen] = useState(release)
  const [g, setG] = useState<JobGrants>(initial ?? { view: [], edit: [], run: [] })
  const [waived, setWaived] = useState<string[]>(initialWaived)
  const toggle = (k: keyof JobGrants, r: Role) =>
    setG({ ...g, [k]: g[k].includes(r) ? g[k].filter((x) => x !== r) : [...g[k], r] })
  return (
    <div className="card">
      <p className="muted">
        You are admitting release{" "}
        {short(seen)}. Roles that may view, edit (pause or resume the schedule) and run this job. Nothing is granted
        unless ticked.
      </p>
      {seen !== release && <p className="error">It changed while this was open: close and open it again.</p>}
      <table>
        <thead>
          <tr>
            <th>Role</th>
            <th>View</th>
            <th>Edit</th>
            <th>Run</th>
          </tr>
        </thead>
        <tbody>
          {ASSIGNABLE.map((r) => (
            <tr key={r}>
              <td>{r}</td>
              {(["view", "edit", "run"] as const).map((k) => (
                <td key={k}>
                  <input
                    type="checkbox"
                    aria-label={`${k} ${r}`}
                    checked={g[k].includes(r)}
                    onChange={() => toggle(k, r)}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {writeTools.length > 0 && (
        <>
          <p className="muted">
            Write tools that skip human approval when the job runs on its schedule. Runs started by hand still ask a
            human, and hard limits still apply.
          </p>
          {writeTools.map((t) => (
            <label key={t}>
              <input
                type="checkbox"
                aria-label={`waive approval ${t}`}
                checked={waived.includes(t)}
                onChange={() => setWaived(waived.includes(t) ? waived.filter((x) => x !== t) : [...waived, t])}
              />{" "}
              {t}
            </label>
          ))}
        </>
      )}
      <button className="primary" onClick={() => void onSave({ ...g, release: seen, waiveApproval: waived })}>
        Save assignments
      </button>
    </div>
  )
}
