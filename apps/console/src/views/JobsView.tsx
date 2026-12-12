import { useState } from "react";
import { api } from "../api";
import { usePoll } from "../usePoll";
import type { JobView } from "@agent-platform/control-api/types";

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "none");
const trigger = (j: JobView) => [
  j.manual ? "manual" : undefined,
  j.schedule ? (j.schedule.cron ? `cron ${j.schedule.cron} (${j.schedule.timezone})` : `every ${j.schedule.every}`) : undefined,
].filter(Boolean).join(" + ");

export function JobsView() {
  const jobs = usePoll(api.jobs, undefined, 5000);
  return (
    <section>
      <h2>Jobs</h2>
      <p className="muted">A job is a run defined in git. Starting one, by hand or by schedule, creates an ordinary run: writes still need a human approval.</p>
      {jobs.error && <p className="error">{jobs.error}</p>}
      {jobs.data?.length === 0 && <p className="muted">No jobs are defined for your tenant.</p>}
      {jobs.data?.map((j) => <JobCard key={j.id} job={j} onChanged={() => void jobs.refresh()} />)}
    </section>
  );
}

function JobCard({ job, onChanged }: { job: JobView; onChanged: () => void }) {
  const [message, setMessage] = useState<string>();
  const act = async (f: () => Promise<string>) => {
    try { setMessage(await f()); onChanged(); } catch (e) { setMessage((e as Error).message); }
  };
  const s = job.schedule;
  return (
    <div className="card" aria-label={`job ${job.id}`}>
      <div><strong>{job.name}</strong> <span className="muted">{job.id} · agent {job.agentId}</span></div>
      {job.description && <div className="muted">{job.description}</div>}
      <dl>
        <div><dt>Trigger</dt><dd>{trigger(job)}</dd></div>
        {s && <div><dt>Schedule</dt><dd>{s.paused ? "paused" : "active"} · overlap {s.overlap} · next {when(s.nextRuns?.[0])} · last {when(s.lastRunAt)}</dd></div>}
      </dl>
      <div className="row">
        {job.manual && <button className="primary" onClick={() => void act(async () => `Started ${(await api.runJob(job.id)).runId}`)}>Run now</button>}
        {s && <button onClick={() => void act(async () => { await api.pauseJob(job.id, !s.paused); return s.paused ? "Resumed." : "Paused."; })}>{s.paused ? "Resume schedule" : "Pause schedule"}</button>}
      </div>
      {message && <p className="muted">{message}</p>}
    </div>
  );
}
