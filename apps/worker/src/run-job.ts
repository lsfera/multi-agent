import { runJob, signIn } from "./client"

// Development only: starts the job and prints the answer.
//   pnpm --filter @agent-platform/worker run-job <job-id> [user]
const [jobId, user = "bob"] = process.argv.slice(2)
if (!jobId) {
  console.error("usage: run-job <job-id> [user]")
  process.exit(1)
}
await runJob(await signIn(user), jobId, 180)
