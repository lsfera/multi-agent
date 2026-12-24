#!/usr/bin/env node
// An installation on three machines of one's own, for real: each is a Docker daemon of its own in a container, brought up
// by release.sh from a folder as an operator would write it. While runs are under way it gets a new release, and then the
// machine that has the shared address is lost. No request may fail after its first retry, no run may be lost, and no more
// runs may be at work than the job allows.
//
//   node deploy/hosts/hosts-test.mjs
//
// What FROM, PLATFORMS and KEEP do is in test-kit.mjs.
//
// Postgres and Temporal are single stand-ins next to the machines (S4 of docs/scaling-plan.md makes them clusters).
import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import https from "node:https"
import { join } from "node:path"
import { certificate, docker, env, nameOf, pause, ran, say, test, until } from "./test-kit.mjs"

const HOSTS = ["one", "two", "three"]
const LIMIT = 3 // runs of the job at work at once
const RETRY_AFTER_MS = 5_000 // what a person or a sender of events does when a request fails: tries again, once

// ---- What stands next to the machines ----

/** The model and the API that the agent reads. A run makes READS reads, and its model thinks before each. */
const READS = 8
const stub = `
const http = require("node:http")
http.createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (request.method === "GET") return response.end(JSON.stringify([{ id: "I-1", count: 0 }]))
    const user = JSON.parse(body).messages[1].content
    const reads = user.split(/kind="tool_result/).length - 1
    const [name, args] = reads < ${READS} ? ["stock__listItems", { page: reads }] : ["finish_run", { answer: "done" }]
    setTimeout(() => response.end(JSON.stringify({ choices: [{
      finish_reason: "tool_calls",
      message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
    }] })), 700)
  })
}).listen(9000)`

/** The next to last address of the network: Docker gives out the first ones. */
const spare = (subnet) => {
  const [base, bits] = subnet.split("/")
  const first = base.split(".").reduce((n, part) => n * 256 + Number(part), 0)
  const last = first + 2 ** (32 - Number(bits)) - 3
  return { address: [24, 16, 8, 0].map((shift) => Math.floor(last / 2 ** shift) % 256).join("."), bits }
}

await test(async ({ named, folder, check, on, beside, ...kit }) => {
  say("three machines, a registry, Postgres and Temporal")
  const stack = await readFile(new URL("../compose/stack.yml", import.meta.url), "utf8")
  const image = (service) => new RegExp(`\\n  ${service}:\\n    image: (\\S+)`).exec(stack)[1]
  const node =
    /^ARG NODE_IMAGE=(\S+)$/m.exec(await readFile(new URL("../images/Dockerfile", import.meta.url), "utf8"))[1]
  const [postgres, temporal, upstream] = await Promise.all([
    beside("postgres", image("postgres"), ["--env", "POSTGRES_USER=platform", "--env", "POSTGRES_PASSWORD=platform"]),
    beside("temporal", image("temporal"), [], ["server", "start-dev", "--ip", "0.0.0.0"]),
    beside("stub", node, [], ["node", "-e", stub]),
    kit.registries()
  ])
  const hosts = await Promise.all(HOSTS.map(kit.machine))
  const { earlier, next } = await kit.releases(hosts[0])
  /** Runs a release's release.sh, and gives how long it took. */
  const release = async (from) => {
    const started = Date.now()
    await ran(join(from, "release.sh"), [folder], { DRAIN_SECONDS: "3" })
    return Math.round((Date.now() - started) / 1000)
  }

  // ---- The operator's folder ----

  const subnet = await docker(["network", "inspect", named("net"), "--format", "{{(index .IPAM.Config 0).Subnet}}"])
  const shared = spare(subnet)
  const url = `http://${shared.address}:8080`
  // In both forms: a release up to 2026-12-24 reads platform.env, tenants/<id>.env and the certificate of own-machines.env.
  for (const part of ["control", "workers", "tenants/acme", "tenants/globex", "platform", "gateway"]) {
    await mkdir(join(folder, part), { recursive: true })
  }
  await certificate(shared.address, join(folder, "gateway"))
  await writeFile(
    join(folder, "own-machines.env"),
    env({
      SHARED_ADDRESS: `${shared.address}/${shared.bits}`,
      TLS_CERTIFICATE_FILE: "gateway/tls.crt",
      TLS_KEY_FILE: "gateway/tls.key"
    })
  )
  const temporalAt = { TEMPORAL_ADDRESS: `${temporal}:7233`, INGEST_TOKEN: "dev-ingest" }
  const settingsOf = async (part, settings) => {
    await writeFile(join(folder, `${part}.env`), env(settings))
    await writeFile(join(folder, part, "settings.env"), env(settings))
  }
  const platform = (settings) =>
    settingsOf("platform", {
      AUTH_MODE: "dev",
      DATABASE_URL: `postgres://platform:platform@${postgres}:5432/platform`,
      ...temporalAt,
      ...settings
    })
  await platform({})
  for (const tenant of ["acme", "globex"]) {
    const settings = { ...temporalAt, OLLAMA_URL: `http://${upstream}:9000`, REST_INTERNAL_HOSTS: upstream }
    await settingsOf(`tenants/${tenant}`, { CONTROL_API_URL: `http://${shared.address}:8081`, ...settings })
    // The new form also has the workers call over HTTPS, and trust the operator's own certificate.
    const secure = { CONTROL_API_URL: `https://${shared.address}:8444`, ...settings }
    await writeFile(join(folder, "tenants", tenant, "settings.env"), env(secure))
    await cp(join(folder, "gateway/tls.crt"), join(folder, "tenants", tenant, "ca.pem"))
  }
  const at = (h) => ({ DOCKER_HOST: h.docker })
  const worksFor = (h, tenants) => writeFile(join(folder, `workers/${h.name}.env`), env({ ...at(h), TENANTS: tenants }))
  for (const h of hosts) {
    await writeFile(join(folder, `control/${h.name}.env`), env({ ...at(h), HOST_ADDRESS: h.address }))
    await worksFor(h, h === hosts[2] ? "acme globex" : "acme")
  }

  // ---- The installation, from nothing ----

  say(`the first release: ${await nameOf(earlier)}`)
  check(true, `release.sh brought up three machines in ${await release(earlier)} s`)
  const holders = async () => {
    const has = await Promise.all(
      hosts.map((h) =>
        docker(["exec", named(h.name), "ip", "-4", "addr", "show"]).then(
          (a) => a.includes(` ${shared.address}/`),
          () => false
        )
      )
    )
    return hosts.filter((_, i) => has[i])
  }
  const readyOf = (h) =>
    fetch(`http://${h.address}:8080/readyz`, { signal: AbortSignal.timeout(4_000) }).then((r) => r.ok)
  check((await Promise.all(hosts.map(readyOf))).every(Boolean), "each machine says that it is ready")
  await until("one machine has the shared address", 20, async () => (await holders()).length === 1)
  const ca = await readFile(join(folder, "gateway/tls.crt"))
  const secure = (at) =>
    new Promise((resolve) =>
      https.get(`https://${shared.address}${at}`, { ca }, (r) => resolve(r.statusCode)).on(
        "error",
        (e) => resolve(e.code)
      )
    )
  const [people, programs] = [await secure("/auth/config"), await secure(":8444/internal/limits")]
  check(
    people === 200 && programs === 403,
    `HTTPS with the operator's certificate: people get the API (${people}), a program without its token nothing (${programs})`
  )
  const wrongDoor = [(await fetch(`${url}/internal/limits`)).status, (await fetch(`${url}/installer/grants`)).status]
  check(
    wrongDoor.every((s) => s === 404),
    `what workers and the installer call is not on the public port (${wrongDoor})`
  )

  const large = await fetch(`http://${shared.address}:8081/internal/events`, { method: "POST", body: "x".repeat(15e6) })
  check(large.status === 403, `a worker's report of 15 MB reaches the API, which asks for its token (${large.status})`)

  say("a release that cannot start")
  await platform({ AUTH_MODE: "" }) // no way to sign in: the API refuses to start
  const refused = await release(earlier).then(() => "", (e) => e.message)
  check(
    refused.includes("control host one is not ready") && refused.includes("AUTH_MODE"),
    "release.sh stops at the first machine, and shows what its API says"
  )
  const still = await Promise.all(hosts.map((h) => readyOf(h).catch(() => false)))
  const answers = await until("the shared address answers", 10, () => fetch(`${url}/auth/config`).then((r) => r.ok))
  check(`${still}` === "false,true,true" && answers, `the others go on (ready: ${still})`)
  await platform({})

  // ---- An agent and a job of its own, all through the shared address ----

  const signIn = async (userId) => {
    const r = await fetch(`${url}/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId })
    })
    return (await r.json()).token
  }
  const tokens = {}
  for (const who of ["carol", "mia", "dave"]) tokens[who] = await signIn(who)
  const ask = (who, method, path, body) =>
    fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000)
    })
  const ok = async (...args) => {
    const r = await ask(...args)
    const text = await r.text()
    if (r.status !== 200) throw new Error(`${args[1]} ${args[2]}: ${r.status} ${text}`)
    return JSON.parse(text)
  }
  await ok("carol", "POST", "/api/integrations", {
    id: "stock",
    baseUrl: `http://${upstream}:9000`,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: {
        "/items": {
          get: { operationId: "listItems", parameters: [{ name: "page", in: "query", schema: { type: "integer" } }] }
        }
      }
    },
    operations: [{ id: "listItems", description: "Items", classification: "internal" }]
  })
  await ok("carol", "POST", "/api/definitions/agents", {
    id: "stock-clerk",
    name: "Stock clerk",
    description: "Reads the stock",
    riskTier: "standard",
    instructions: "Read, then answer.",
    tools: ["stock.listItems"],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 20, approvalTimeoutMs: 60_000 },
    model: { provider: "ollama", id: "stand-in" }
  })
  await ok("carol", "POST", "/api/definitions/jobs", {
    id: "count-stock",
    name: "Count the stock",
    agentId: "stock-clerk",
    input: { what: "all" },
    manual: true,
    concurrentRuns: LIMIT
  })
  const job = async () => (await ok("mia", "GET", "/api/jobs")).find((j) => j.id === "count-stock")
  await until("the workers serve the agent", 60, async () => (await job())?.agent)
  await until("the job is admitted", 30, async () =>
    (await ask("mia", "POST", "/api/jobs/count-stock/admit", {
      release: (await job()).release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })).ok)

  // ---- People, senders of events and runs, for as long as something goes on ----

  /** What a kind of request saw: how many were made, how many needed their retry, and what the retry said when it failed. */
  const traffic = {
    "a person's request": { path: "/api/me", wanted: 200 },
    "the console": { path: "/", wanted: 200 },
    "an event": { path: "/hooks/none", method: "POST", wanted: 404 } // no such job: the hook port answered
  }
  const runs = []
  const during = async (what, f) => {
    say(what)
    let going = true
    const all = []
    const seen = {}
    for (const [name, r] of Object.entries(traffic)) {
      const s = seen[name] = { made: 0, retried: [], lost: [] }
      const once = () =>
        ask("dave", r.method ?? "GET", r.path).then(
          (a) => a.body?.cancel().then(() => a.status),
          (e) => e.cause?.code ?? e.name
        )
      all.push((async () => {
        const open = []
        while (going) {
          s.made++
          open.push((async () => {
            const first = await once()
            if (first === r.wanted) return
            s.retried.push(first)
            await pause(RETRY_AFTER_MS)
            const again = await once()
            if (again !== r.wanted) s.lost.push(again)
          })())
          await pause(200)
        }
        await Promise.all(open)
      })())
    }
    let most = 0
    all.push((async () => {
      while (going) {
        const n = await docker([
          ...["exec", named("postgres"), "psql", "-U", "platform", "-tAc"],
          "SELECT count(*) FROM runs WHERE status = 'running' AND parent IS NULL"
        ])
        most = Math.max(most, Number(n))
        await pause(300)
      }
    })())
    const mine = []
    all.push((async () => {
      while (going) {
        const started = await ask("dave", "POST", "/api/jobs/count-stock/run", {}).then(
          (r) => r.json(),
          () => undefined
        )
        if (started?.runId) mine.push(started.runId)
        await pause(2_000)
      }
    })())
    try {
      await pause(6_000) // some runs are at work, and some wait
      await f()
    } finally {
      going = false
      await Promise.allSettled(all)
    }
    await Promise.all(all)
    runs.push(...mine)
    for (const [name, s] of Object.entries(seen)) {
      check(
        s.lost.length === 0,
        `${name}: ${s.made} made, ${s.retried.length} tried again after ${RETRY_AFTER_MS / 1000} s (${[
          ...new Set(s.retried)
        ]}), ${s.lost.length} lost ${s.lost.slice(0, 5)}`
      )
    }
    const began = Date.now()
    const outcomes = await until("every run ends", 420, async () => {
      const now = await Promise.all(mine.map((r) => ok("dave", "GET", `/api/runs/${r}`)))
      return now.every((r) => r.run.outcome !== undefined) && now.map((r) => r.run.outcome)
    })
    const bad = outcomes.filter((o) => o !== "succeeded")
    check(
      mine.length > 0 && bad.length === 0,
      `${mine.length} runs, ${bad.length} of them not succeeded ${bad}; the last ended ${
        Math.round((Date.now() - began) / 1000)
      } s later`
    )
    check(most > 0 && most <= LIMIT, `at most ${most} runs at work at once, of ${LIMIT} allowed`)
  }

  await worksFor(hosts[2], "acme")
  await during("another release, one machine at a time", async () => {
    check(true, `release.sh replaced everything in ${await release(next)} s`)
    const left = await Promise.all(
      hosts.map((h) => on(h, "ps", "--format", "{{.Label \"com.docker.compose.project\"}} {{.Mounts}}", "--no-trunc"))
    )
    const old = `content-${await nameOf(earlier)}`
    check(left.every((l) => !l.includes(old) && l.includes("content-next")), "no container reads the old release")
    check(!left[2].includes("worker-globex"), "a tenant that a machine no longer works for has no worker there")
  })

  const [holder] = await holders()
  await during(`the machine with the shared address is lost (${holder.name})`, async () => {
    await docker(["kill", named(holder.name)])
    const lost = Date.now()
    const next = await until("another machine has the address", 30, async () => (await holders())[0])
    check(next.name !== holder.name, `${next.name} has the address after ${((Date.now() - lost) / 1000).toFixed(1)} s`)
    await pause(20_000)
  })

  say("the lost machine comes back, and nobody does anything")
  await docker(["start", named(holder.name)])
  check(await until("it is ready again", 90, () => readyOf(holder)), "it is ready again")
  await pause(4_000)
  check((await holders()).length === 1, "one machine has the shared address")
})
