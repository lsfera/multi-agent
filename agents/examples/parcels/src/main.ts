import { Effect } from "effect"
import { ollama } from "./ollama"
import { QUESTION, runParcels } from "./scenario"

// Ask the parcels assistant with a local model, and see what it called:
//   OLLAMA_MODEL=<model> pnpm --filter @agent-platform/parcels-example ask "Which parcels to Naples are lost?"

const main = Effect.gen(function*() {
  const { model, gateway } = yield* ollama
  const question = process.argv.slice(2).join(" ").trim() || QUESTION
  const run = yield* runParcels({ gateway, model, question })
  console.log(`question: ${question}`)
  for (const c of run.calls) console.log(`model called ${c.tool} ${JSON.stringify(c.args)}`)
  for (const r of run.received) console.log(`API received GET ${r.url}`)
  if (run.result.status !== "succeeded") {
    for (const a of run.audit) console.log(`audit ${a.step}: ${a.outcome}`)
  }
  console.log(`${run.result.status}: ${JSON.stringify(run.result.output ?? {}, null, 2)}`)
})

Effect.runPromise(main).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
