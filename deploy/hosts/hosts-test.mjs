#!/usr/bin/env node
// An installation on three machines of one's own, for real: each is a Docker daemon of its own in a container, brought up
// by release.sh from a folder as an operator would write it. While runs are under way it gets a new release, and then the
// machine that has the shared address is lost. No request may fail after its first retry, no run may be lost, and no more
// runs may be at work than the job allows. Then a worker machine leaves its pool and joins it again, under the same load.
//
//   node deploy/hosts/hosts-test.mjs                Postgres and Temporal are the operator's: single stand-ins next to the machines
//   node deploy/hosts/hosts-test.mjs --clusters     each machine keeps a copy of both. The one that is lost is the one whose
//                                                   Postgres writes; then one is replaced, and all start from a backup
//
// What FROM, PLATFORMS and KEEP do is in test-kit.mjs.
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import https from "node:https"
import { join } from "node:path"
import { certificate, docker, dueDates, env, nameOf, pause, ran, say, test, until, upOn } from "./test-kit.mjs"

const CLUSTERS = process.argv.includes("--clusters")
const HOSTS = ["one", "two", "three"]
const LIMIT = 3 // runs of the job at work at once
const GOING = 20 // runs started and not ended, at most: some always wait, however long a release takes
const RETRY_AFTER_MS = 5_000 // what a person or a sender of events does when a request fails: tries again

// ---- What stands next to the machines ----

/**
 * The model and the API that the agent reads. A run makes READS reads, and its model thinks before each. An agent with the tool
 * server `due-date` asks that one as often.
 */
const READS = 8
const stub = `
const http = require("node:http")
const measured = {}
http.createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    // What the API measures, as a collector of OpenTelemetry gets it: the most that was said of each pool.
    if (request.url === "/v1/metrics") {
      const all = JSON.parse(body).resourceMetrics.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics))
      for (const p of all.find((m) => m.name === "agent_platform.pool.runs_at_work")?.gauge.dataPoints ?? []) {
        const pool = p.attributes[0].value.stringValue
        measured[pool] = Math.max(measured[pool] ?? 0, Number(p.asDouble ?? p.asInt))
      }
      return response.end("{}")
    }
    if (request.url === "/measured") return response.end(JSON.stringify(measured))
    if (request.method === "GET") return response.end(JSON.stringify([{ id: "I-1", count: 0 }]))
    const { messages, tools } = JSON.parse(body)
    const reads = messages[1].content.split(/kind="tool_result/).length - 1
    const due = tools.map((t) => t.function.name).find((name) => name.startsWith("due-date"))
    const read = due ? [due, { invoice_date: "2026-11-25", days: 30 + reads, country: "IT" }] : ["stock__listItems", { page: reads }]
    const [name, args] = reads < ${READS} ? read : ["finish_run", { answer: "done" }]
    setTimeout(() => response.end(JSON.stringify({ choices: [{
      finish_reason: "tool_calls",
      message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
    }] })), 700)
  })
}).listen(9000)`

/** In a container of Patroni: gives the lock of its Postgres the number of an early thread of Patroni. */
const STALE_LOCK = `
threads=$(for t in /proc/[0-9]*/task; do echo "$(ls $t | wc -l) $(ls $t | sort -n | sed -n 5p)"; done)
number=$(echo "$threads" | sort -n | tail -n 1 | cut -d" " -f2)
sed -i "1s/.*/$number/" /var/run/postgresql/.s.PGSQL.5432.lock`

/** The next to last address of the network: Docker gives out the first ones. */
const spare = (subnet) => {
  const [base, bits] = subnet.split("/")
  const first = base.split(".").reduce((n, part) => n * 256 + Number(part), 0)
  const last = first + 2 ** (32 - Number(bits)) - 3
  return { address: [24, 16, 8, 0].map((shift) => Math.floor(last / 2 ** shift) % 256).join("."), bits }
}

await test(async ({ named, folder, check, on, beside, ...kit }) => {
  say(`three machines, a registry${CLUSTERS ? "" : ", Postgres and Temporal"}`)
  const stack = await readFile(new URL("../compose/stack.yml", import.meta.url), "utf8")
  const image = (service) => new RegExp(`\\n  ${service}:\\n    image: (\\S+)`).exec(stack)[1]
  const node =
    /^ARG NODE_IMAGE=(\S+)$/m.exec(await readFile(new URL("../images/Dockerfile", import.meta.url), "utf8"))[1]
  const [postgres, temporal, upstream] = await Promise.all([
    CLUSTERS ||
    beside("postgres", image("postgres"), ["--env", "POSTGRES_USER=platform", "--env", "POSTGRES_PASSWORD=platform"]),
    CLUSTERS || beside("temporal", image("temporal"), [], ["server", "start-dev", "--ip", "0.0.0.0"]),
    beside("stub", node, [], ["node", "-e", stub]),
    kit.registries()
  ])
  const hosts = await Promise.all(HOSTS.map(kit.machine))
  const { earlier, next, push, same } = await kit.releases(
    hosts[0],
    async (r) => !CLUSTERS || existsSync(join(r, "clusters.yml"))
  )
  if (CLUSTERS) await kit.stocked(hosts[0], earlier, next)
  else {
    // For newer packages of the systems under the images, the same files make another release, but only when asked to.
    check(/Nothing to release: .*the same files/.test(await push()), "the same files are not released twice")
    const [, again] = /\*\*Release (\S+)\*\*/.exec(await push({ AGAIN: "on" })) ?? []
    const today = new Date().toISOString().slice(0, 10)
    check(again?.startsWith(`${today}-`), `unless they are to be built again: ${again}`)
    check(/is there already/.test(await push({ AGAIN: "on" })), "once a day")
  }
  /** Runs a release's release.sh, and gives how long it took. */
  const release = async (from, ...more) => {
    const started = Date.now()
    const hears = typeof more.at(-1) === "function" ? more.pop() : undefined
    await ran(join(from, "release.sh"), [folder, ...more], { DRAIN_SECONDS: "3" }, hears)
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
      ...(CLUSTERS ? { CLUSTERS: "on" } : {}),
      TLS_CERTIFICATE_FILE: "gateway/tls.crt",
      TLS_KEY_FILE: "gateway/tls.key"
    })
  )
  // With clusters release.sh makes what these say, and Temporal asks everyone for a credential.
  const temporalAt = CLUSTERS ? {} : { TEMPORAL_ADDRESS: `${temporal}:7233`, INGEST_TOKEN: "dev-ingest" }
  const installers = { acme: "installs-for-acme", globex: "installs-for-globex" }
  if (CLUSTERS) {
    const none = { teams: [], secrets: [] }
    await writeFile(
      join(folder, "platform/scopes.json"),
      JSON.stringify({ levels: ["organization", "tenant"], organization: {}, tenants: { acme: none, globex: none } })
    )
  }
  const settingsOf = async (part, settings) => {
    await writeFile(join(folder, `${part}.env`), env(settings))
    await writeFile(join(folder, part, "settings.env"), env(settings))
  }
  const platform = (settings) =>
    settingsOf("platform", {
      AUTH_MODE: "dev",
      ...(CLUSTERS ? {} : { DATABASE_URL: `postgres://platform:platform@${postgres}:5432/platform` }),
      ...temporalAt,
      ...(CLUSTERS ? {} : { INSTALLER_TOKENS: Object.entries(installers).map((i) => i.join("=")).join(",") }),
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
    if (!CLUSTERS) {
      await mkdir(join(folder, "tenants", tenant, "secrets"))
      await writeFile(join(folder, "tenants", tenant, "secrets/installer"), installers[tenant])
    }
  }
  const at = (h) => ({ DOCKER_HOST: h.docker })
  const worksFor = (h, tenants) => writeFile(join(folder, `workers/${h.name}.env`), env({ ...at(h), TENANTS: tenants }))
  const controls = (h) => writeFile(join(folder, `control/${h.name}.env`), env({ ...at(h), HOST_ADDRESS: h.address }))
  for (const h of hosts) {
    await controls(h)
    await worksFor(h, h === hosts[2] ? "acme globex" : "acme")
  }

  /** What a copy of Postgres on a machine says. */
  const sqlOn = (h, query) =>
    on(h, "exec", "platform-base-postgres-1", "psql", ...["-U", "postgres", "-d", "platform", "-tAc", query])
  const sql = async (query) => {
    if (!CLUSTERS) return docker(["exec", named("postgres"), "psql", "-U", "platform", "-tAc", query])
    for (const h of hosts) {
      const said = await sqlOn(h, query).catch(() => undefined)
      if (said !== undefined) return said
    }
    throw new Error("no copy of Postgres answers")
  }
  /** The machine whose copy of Postgres writes, among some: one that is lost is long in not answering. */
  const writer = async (among = hosts) => {
    const recovering = await Promise.all(among.map((h) => sqlOn(h, "SELECT pg_is_in_recovery()").catch(() => "")))
    return among.find((_, i) => recovering[i] === "f")
  }
  /** How many copies the one that writes has: one that confirms, and all that follow. */
  const followers = async () => {
    const h = await writer()
    return h && Number(await sqlOn(h, "SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming'"))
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
  /** Follows the shared address until it is asked where that has been, one machine after another. */
  const followed = () => {
    const been = []
    let going = true
    const watched = (async () => {
      for (; going; await pause(300)) {
        const now = (await holders()).map((h) => h.name).join(" and ")
        if (now && now !== been.at(-1)) been.push(now)
      }
    })()
    return async () => {
      going = false
      await watched
      return been
    }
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
  const stopped = /control host (\w+) is not ready/.exec(refused)?.[1]
  check(
    stopped !== undefined && refused.includes("AUTH_MODE"),
    `release.sh stops at the first machine that has its turn (${stopped}), and shows what its API says`
  )
  const still = await Promise.all(hosts.map((h) => readyOf(h).catch(() => false)))
  const answers = await until("the shared address answers", 10, () => fetch(`${url}/auth/config`).then((r) => r.ok))
  check(`${still}` === `${hosts.map((h) => h.name !== stopped)}` && answers, `the others go on (ready: ${still})`)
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
  const admitted = async (id) => {
    const job = async () => (await ok("mia", "GET", "/api/jobs")).find((j) => j.id === id)
    await until(`the workers serve the agent of ${id}`, 60, async () => (await job())?.agent)
    await until(`${id} is admitted`, 30, async () =>
      (await ask("mia", "POST", `/api/jobs/${id}/admit`, {
        release: (await job()).release,
        view: ["operator"],
        edit: [],
        run: ["operator"]
      })).ok)
  }
  await admitted("count-stock")

  // ---- People, senders of events and runs, for as long as something goes on ----

  /** What a kind of request saw: how many were made, how many needed their retry, and what the retry said when it failed. */
  const traffic = {
    "a person's request": { path: "/api/me", wanted: 200 },
    "the console": { path: "/", wanted: 200 },
    "an event": { path: "/hooks/none", method: "POST", wanted: 404 } // no such job: the hook port answered
  }
  const runs = []
  const jobs = ["count-stock"]
  /** Until all of these runs have ended: how many did not succeed, and how long it took. */
  const ended = async (mine) => {
    const began = Date.now()
    const outcomes = await until("every run ends", 420, async () => {
      const now = await Promise.all(mine.map((r) => ok("dave", "GET", `/api/runs/${r}`)))
      return now.every((r) => r.run.outcome !== undefined) && now.map((r) => r.run.outcome)
    })
    const bad = outcomes.filter((o) => o !== "succeeded")
    return { bad, seconds: Math.round((Date.now() - began) / 1000) }
  }
  const during = async (what, f, retries = 1) => {
    say(what)
    const began = Date.now()
    const said = (code) => `${code} after ${((Date.now() - began) / 1000).toFixed(1)} s`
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
            const heard = [said(first)]
            let again
            for (let n = 0; n < retries && again !== r.wanted; n++) {
              await pause(RETRY_AFTER_MS)
              again = await once()
              heard.push(said(again))
            }
            if (again !== r.wanted) s.lost.push(heard.join(", "))
          })())
          await pause(200)
        }
        await Promise.all(open)
      })())
    }
    let most = 0
    let unended = 0
    all.push((async () => {
      while (going) {
        const counts = await sql(
          "SELECT count(*) FILTER (WHERE status = 'running' AND agent_id = 'stock-clerk') || ' ' ||"
            + " count(*) FILTER (WHERE status IN ('queued', 'running')) FROM runs"
        )
        const [working, open = 0] = counts.split(" ").map(Number)
        most = Math.max(most, working)
        unended = open
        await pause(300)
      }
    })())
    const mine = []
    all.push((async () => {
      for (let n = 0; going; await pause(2_000)) {
        if (unended >= GOING) continue
        // While a machine goes, a gateway may answer with a page of its own.
        const started = await ask("dave", "POST", `/api/jobs/${jobs[n++ % jobs.length]}/run`, {}).then((r) => r.json())
          .catch(() => undefined)
        if (started?.runId) mine.push(started.runId)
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
        `${name}: ${s.made} made, ${s.retried.length} tried again, ${
          RETRY_AFTER_MS / 1000
        } s apart, ${retries} at most (${[
          ...new Set(s.retried)
        ]}), ${s.lost.length} lost ${s.lost.slice(0, 5).join("; ")}`
      )
    }
    // The reason is in the log of the gateway that had the address, and at the end of the test that is another container.
    for (const h of Object.values(seen).some((s) => s.lost.length > 0) ? hosts : []) {
      const its = await ran(
        "docker",
        ["logs", "--since", new Date(began).toISOString(), "platform-control-gateway-1"],
        at(h)
      )
        .catch(() => "")
      const why = its.split("\n").filter((l) => /\[(error|warn)\]/.test(l) && !l.includes("/-/"))
      console.log(`--- ${h.name}: its gateway, ${why.length} times\n${why.slice(-40).join("\n")}`)
    }
    // What passes is said as such: people are to ask again, and the console does so by itself.
    const faults = Object.values(seen).flatMap((s) => s.retried).filter((code) => code === 500)
    check(faults.length === 0, `nobody is told of a fault (${faults.length} times 500)`)
    const { bad, seconds } = await ended(mine)
    check(
      mine.length > 0 && bad.length === 0,
      `${mine.length} runs, ${bad.length} of them not succeeded ${bad}; the last ended ${seconds} s later`
    )
    check(most > 0 && most <= LIMIT, `at most ${most} runs at work at once, of ${LIMIT} allowed`)
  }

  await worksFor(hosts[2], "acme")
  // Another certificate for Temporal: Postgres and all that goes with it is replaced too, whatever the two releases have.
  if (CLUSTERS) await rm(join(folder, "base/server.pem"))
  const bases = () =>
    Promise.all(
      hosts.map((h) => on(h, "ps", "--quiet", "--filter", "name=platform-base-(etcd|postgres|temporal|balancer)-1"))
    )
  const before = CLUSTERS && (await bases())
  /** It counts how often another copy of Postgres began to write. */
  const timeline = async () =>
    CLUSTERS && parseInt(await sql("SELECT left(pg_walfile_name(pg_current_wal_lsn()), 8)"), 16)
  await during("another release, one machine at a time", async () => {
    const [began, address] = [await timeline(), followed()]
    let took
    const tries = await kit.silent(async (hears) => (took = await release(next, hears)))
    check(
      tries > 0 || same,
      `release.sh replaced everything in ${took} s, though the registry was silent at first (tried again: ${tries})`
    )
    if (CLUSTERS) {
      const now = (await bases()).join("\n").split("\n")
      check(
        now.length === 12 && !now.some((c) => before.join("\n").includes(c)) && (await followers()) === 2,
        "each machine has another Postgres and Temporal, and both other copies follow the one that writes"
      )
      const times = (await timeline()) - began
      check(times === 1, `another copy began to write once (${times}), as the one that wrote had its turn last`)
    }
    const been = await address()
    check(been.length <= (CLUSTERS ? 3 : 2), `the address moved no more than it has to (${been})`)
    const left = await Promise.all(
      hosts.map((h) => on(h, "ps", "--format", "{{.Label \"com.docker.compose.project\"}} {{.Mounts}}", "--no-trunc"))
    )
    const old = `content-${await nameOf(earlier)}`
    check(left.every((l) => !l.includes(old) && l.includes("content-next")), "no container reads the old release")
    check(!left[2].includes("worker-globex"), "a tenant that a machine no longer works for has no worker there")
  })

  /** The machines are in pools, which their tenants name. One changes to the other's pool under load, and back. */
  const pools = async () => {
    const [none, scopes] = [{ teams: [], secrets: [] }, join(folder, "platform/scopes.json")]
    const levels = { levels: ["organization", "tenant"], organization: {} }
    await writeFile(scopes, JSON.stringify({ ...levels, tenants: { acme: none, globex: { ...none, pool: "apart" } } }))
    const inPool = (h, pool) => writeFile(join(folder, `workers/${h.name}.env`), env({ ...at(h), POOL: pool }))
    const [one, two, three] = hosts
    for (const h of [one, two]) await inPool(h, "shared")
    await inPool(three, "nobodys")
    const refusal = await release(next).then(() => "", (e) => e.message)
    check(
      refusal.includes("three.env: no tenant of platform/scopes.json is in the pool nobodys"),
      "a pool of nobody's is refused"
    )
    await platform({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://${upstream}:9000`, OTEL_METRICS_EXPORTER: "otlp" })
    const workersOn = async (h) =>
      (await on(h, "ps", "--format", "{{.Names}}", "--filter", "name=^worker-")).split("\n").sort().join()
    await during("a worker machine leaves the pool, and joins it again", async () => {
      const address = followed()
      await inPool(three, "apart")
      check(true, `release.sh took it out in ${await release(next)} s`)
      const now = await Promise.all(hosts.map(workersOn))
      check(
        `${now}` === "worker-acme-worker-1,worker-acme-worker-1,worker-globex-worker-1",
        `each machine has the workers of its pool (${now})`
      )
      await inPool(three, "shared")
      check(true, `release.sh put it back in ${await release(next)} s`)
      check((await workersOn(three)) === "worker-acme-worker-1", "it works for that pool alone again")
      const been = await address()
      check(been.length === 1, `the address stayed where it was, as nothing that answers there was replaced (${been})`)
    })
    const measured = await (await fetch(`http://${upstream}:9000/measured`)).json()
    check(
      measured.shared > 0 && measured.shared <= GOING && measured.apart === 0,
      `the API measured what a group of machines follows: ${JSON.stringify(measured)}`
    )
  }

  say("a tool server is granted, and one machine loses its own")
  const granted = Date.now()
  const standing = await dueDates(ok, "carol")
  const runsOn = (n) =>
    until(`the tool server runs on ${n} machines`, 180, async () => upOn(await standing()).length === n)
  await runsOn(3)
  check(true, `it runs on each of the three after ${Math.round((Date.now() - granted) / 1000)} s`)
  const [inspected] = JSON.parse(await on(hosts[0], "inspect", "mcp-due-date-acme"))
  check(
    `${Object.keys(inspected.NetworkSettings.Networks)}` === "platform-tools"
      && Object.keys(inspected.HostConfig.PortBindings ?? {}).length === 0,
    "it is on the servers' network only, and has no port"
  )
  await ok("carol", "POST", "/api/definitions/jobs", {
    id: "when-to-pay",
    name: "When to pay",
    agentId: "due-clerk",
    input: { what: "all" },
    manual: true
  })
  await admitted("when-to-pay")
  const startsMany = (n) =>
    Promise.all(
      Array.from({ length: n }, async () => (await ok("dave", "POST", "/api/jobs/when-to-pay/run", {})).runId)
    )
  // Its installer first, which would put the server back within seconds.
  await on(hosts[0], "stop", "platform-tools-installer-1")
  await on(hosts[0], "rm", "--force", "mcp-due-date-acme")
  const { bad, seconds } = await ended(await startsMany(9))
  check(
    bad.length === 0,
    `9 runs of ${READS} calls each went on where the server is, ${bad.length} not succeeded ${bad}; ${seconds} s`
  )
  await on(hosts[0], "start", "platform-tools-installer-1")
  await until("the server is there again", 60, () => on(hosts[0], "inspect", "mcp-due-date-acme"))
  await runsOn(3)
  check(true, "its installer is back, and so is the server")
  jobs.push("when-to-pay")

  // Each move of the address cuts connections: it has to mend something.
  say("the machine with the shared address loses what runs on it, one after another")
  const [keeps] = await holders()
  const itsApi = ["platform-control-api-1", "platform-control-hooks-1"]
  await on(keeps, "stop", ...itsApi)
  const heard = []
  for (const end = Date.now() + 8_000; Date.now() < end; await pause(200)) {
    heard.push(
      ...await Promise.all(
        Object.values(traffic).map((r) =>
          ask("dave", r.method ?? "GET", r.path).then(
            (a) => a.status === r.wanted || a.status,
            (e) => e.cause?.code ?? e.name
          )
        )
      )
    )
  }
  const wrong = heard.filter((h) => h !== true)
  check(
    (await holders())[0] === keeps && !(await readyOf(keeps)) && wrong.length === 0,
    `its API: the others' answer through the same gateway, and the address stays (${heard.length} asked, not answered: ${wrong.length} ${[
      ...new Set(wrong)
    ]})`
  )
  await on(keeps, "start", ...itsApi)
  await until("its API is back", 60, () => readyOf(keeps))
  for (
    const [what, name] of [
      ["its gateway", "platform-control-gateway-1"],
      ...(CLUSTERS ? [["what leads its workers to Temporal", "platform-base-balancer-1"]] : [])
    ]
  ) {
    const [had] = await holders()
    await on(had, "stop", name)
    const has = await until("another machine has the address", 20, async () => {
      const [h] = await holders()
      return h && h !== had && h
    })
    check(true, `${what}: the address goes from ${had.name} to ${has.name}`)
    await on(had, "start", name)
    await until("it is ready again", 60, () => readyOf(had))
  }

  const [holder] = await holders()
  const lost = CLUSTERS ? await writer() : holder
  const its = [
    ...(lost === holder ? ["the shared address"] : []),
    ...(CLUSTERS ? ["the Postgres that writes"] : [])
  ].join(" and ")
  await during(`the machine with ${its} is lost (${lost.name})`, async () => {
    await docker(["kill", named(lost.name)])
    const since = Date.now()
    const seconds = () => ((Date.now() - since) / 1000).toFixed(1)
    const other = async (what, f) => {
      const h = await until(`another machine has ${what}`, 90, async () => {
        const has = await f()
        return has && has !== lost && has
      })
      check(true, `${h.name} has ${what} after ${seconds()} s`)
    }
    await Promise.all([
      other("the address", async () => (await holders())[0]),
      CLUSTERS && other("the Postgres that writes", () => writer(hosts.filter((h) => h !== lost))),
      CLUSTERS && until("the API is ready", 90, () => fetch(`${url}/readyz`).then((r) => r.ok))
        .then(() => check(true, `the API is ready again after ${seconds()} s`))
    ])
    await pause(20_000)
  }, CLUSTERS ? 9 : 1)

  say("the lost machine comes back, and nobody does anything")
  await docker(["start", named(lost.name)])
  check(await until("it is ready again", 90, () => readyOf(lost)), "it is ready again")
  if (CLUSTERS) {
    check(await until("its Postgres follows", 60, async () => (await followers()) === 2), "its Postgres follows")
  }
  await pause(4_000)
  check((await holders()).length === 1, "one machine has the shared address")
  await runsOn(3)
  check(true, "and it has its tool server")
  if (!CLUSTERS) return pools()

  const counted = () => sql("SELECT (SELECT count(*) FROM runs) || ' ' || (SELECT count(*) FROM run_events)")
  // Not the one whose Postgres writes, which is tried above: so there is no long wait for another, only moves in good order.
  const writing = await writer()
  const [gone] = hosts.splice(hosts.findIndex((h) => h !== writing), 1)
  const four = await kit.machine("four")
  hosts.push(four)
  await during(`a machine is lost for good (${gone.name}), and another takes its place`, async () => {
    await docker(["rm", "--force", "--volumes", named(gone.name)])
    await Promise.all(["control", "workers"].map((part) => rm(join(folder, `${part}/${gone.name}.env`))))
    const address = followed()
    await controls(four)
    await worksFor(four, "acme")
    check(true, `release.sh put it there in ${await release(next)} s`)
    check((await followers()) === 2, "both other copies of Postgres follow")
    await until("the new machine has the tool server", 120, async () => upOn(await standing()).includes("four"))
    check(true, "the new machine has the tool server too")
    const members = await on(
      four,
      "exec",
      "platform-base-etcd-1",
      "sh",
      "-c",
      [
        "etcdctl --endpoints https://127.0.0.1:2379 --cacert /settings/nodes.pem --cert /settings/node.pem",
        "--key /settings/node.key member list"
      ].join(" ")
    )
    check(
      members.split("\n").length === 3 && !members.includes(`${gone.address}:`) && members.includes(four.address),
      "the lost one is no longer asked who may write"
    )
    const been = await address()
    check(!been.join().includes("four"), `the new machine did not take the address from another (${been})`)
  }, 3)

  say("all machines start again from a copy")
  const [backup] = (await ran(join(next, "backup.sh"), [folder, join(folder, "copies")])).trim().split("\n").slice(-1)
  const had = await counted()
  const refusal = await release(next, "--restore", backup).then(() => "", (e) => e.message)
  check(refusal.includes("there is a database on"), "it refuses machines that have a database")
  await Promise.all(hosts.map(async (h) => {
    // The lock that a killed Postgres leaves beside its socket names it by its number. Here that is one that a thread of Patroni
    // has in the next container too: postgres.sh has to clear it away, or Postgres waits for that thread to end.
    await on(h, "exec", "platform-base-postgres-1", "sh", "-c", STALE_LOCK)
    const all = await on(h, "ps", "--all", "--quiet")
    await on(h, "rm", "--force", ...all.split("\n"))
    await on(h, "volume", "rm", "platform-database", "platform-etcd")
  }))
  check(true, `release.sh did it in ${await release(next, "--restore", backup)} s`)
  check((await followers()) === 2 && (await counted()) === had, `the runs and their records are there (${had})`)
  await until("a run after it", 90, async () => {
    const r = await ask("dave", "POST", "/api/jobs/count-stock/run", {}).then((a) => a.json())
    return until(
      "it ends",
      80,
      async () => (await ok("dave", "GET", `/api/runs/${r.runId}`)).run.outcome === "succeeded"
    )
  })
  check(true, "and the job runs")
})
