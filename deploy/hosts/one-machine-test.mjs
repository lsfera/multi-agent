#!/usr/bin/env node
// An installation on one machine, for real: a Docker daemon of its own in a container, brought up by release.sh from a
// folder that names the tenants and a sign-in provider (Dex), and nothing else. A run waits for its approval while a new
// release replaces everything. Then a copy of the database is fetched, the machine is thrown away with all that is on it,
// and another is started from the copy: the record is whole, and what waited can still be approved. Whoever ALERT_URL names
// is told when there was no copy for a day.
//
//   node deploy/hosts/one-machine-test.mjs
//
// What FROM, PLATFORMS and KEEP do is in test-kit.mjs.
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import https from "node:https"
import { join } from "node:path"
import { certificate, docker, env, nameOf, ran, say, test, until } from "./test-kit.mjs"

/**
 * The model and the API: the agent reads, then orders, which a person must approve, then ends. GET /orders tells them, and
 * GET /alerts what the alarm of the copies said.
 */
const stub = `
const http = require("node:http")
const orders = []
const alerts = []
http.createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (request.url === "/alerts" && request.method === "POST") alerts.push(JSON.parse(body).text)
    if (request.url === "/alerts") return response.end(JSON.stringify(alerts))
    if (request.url.startsWith("/orders") && request.method === "POST") orders.push(JSON.parse(body))
    if (request.url.startsWith("/orders")) return response.end(JSON.stringify(orders))
    if (request.method === "GET") return response.end(JSON.stringify([{ id: "I-1", count: 0 }]))
    const user = JSON.parse(body).messages[1].content
    const done = user.split(/kind="tool_result/).length - 1
    const who = /order-for-(\\w+)/.exec(user)[1]
    const [name, args] = [["stock__listItems", {}], ["stock__orderItem", { item: who }], ["finish_run", { answer: "done" }]][done]
    response.end(JSON.stringify({ choices: [{
      finish_reason: "tool_calls",
      message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
    }] }))
  })
}).listen(9000)`

/** Asks Temporal about acme's namespace with a credential, over bare HTTP/2, and says gRPC's code: 0 is an answer, 7 a refusal. */
const asksTemporal = `
const name = Buffer.from("agents-acme")
const message = Buffer.concat([Buffer.from([10, name.length]), name])
const client = require("node:http2").connect("https://temporal:7233", { ca: require("node:fs").readFileSync("/settings/temporal-ca.pem") })
const call = client.request({
  ":method": "POST", ":path": "/temporal.api.workflowservice.v1.WorkflowService/DescribeNamespace",
  "content-type": "application/grpc", te: "trailers", authorization: "Bearer " + process.env.TOKEN
})
const said = (h) => { if (h["grpc-status"] !== undefined) { console.log(h["grpc-status"]); client.close() } }
call.on("response", said).on("trailers", said).resume()
call.end(Buffer.concat([Buffer.from([0, 0, 0, 0, message.length]), message]))`

await test(async ({ named, folder: around, check, on, beside, ...kit }) => {
  say("a machine, a registry, a sign-in provider")
  const node =
    /^ARG NODE_IMAGE=(\S+)$/m.exec(await readFile(new URL("../images/Dockerfile", import.meta.url), "utf8"))[1]
  const [upstream, issuer] = await Promise.all([
    beside("stub", node, [], ["node", "-e", stub]),
    kit.dex(),
    kit.registries()
  ])
  let machine = await kit.machine("first")
  const { earlier, next } = await kit.releases(machine, async (release) => existsSync(join(release, "one-machine.yml")))
  const release = async (from, ...more) => {
    const started = Date.now()
    const said = await ran(join(from, "release.sh"), [folder, ...more])
    return { seconds: Math.round((Date.now() - started) / 1000), said }
  }
  const refusalOf = (...args) => release(...args).then(() => "", (e) => e.message)

  // ---- The operator's folder ----

  const folder = join(around, "installation")
  for (const part of ["platform", "tenants/acme", "gateway"]) await mkdir(join(folder, part), { recursive: true })
  const put = (path, text) => writeFile(join(folder, path), text)
  const moveTo = async () => {
    await put("machine.env", env({ DOCKER_HOST: machine.docker, ALERT_URL: `http://${upstream}:9000/alerts` }))
    await certificate(machine.address, join(folder, "gateway"))
  }
  await moveTo()
  const tenantsAre = (...tenants) =>
    put(
      "platform/scopes.json",
      JSON.stringify({
        levels: ["organization", "tenant"],
        organization: {},
        tenants: Object.fromEntries(tenants.map((t) => [t, { teams: [], secrets: [] }]))
      })
    )
  await tenantsAre("acme", "globex")
  await cp(new URL("../compose/dev-directory.json", import.meta.url), join(folder, "platform/directory.json"))
  await put(
    "platform/settings.env",
    env({
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: "console",
      OIDC_USER_CLAIM: "name",
      OIDC_DIRECTORY_FILE: "/settings/directory.json"
    })
  )
  const model = env({ OLLAMA_URL: `http://${upstream}:9000`, REST_INTERNAL_HOSTS: upstream })
  await put("tenants/acme/settings.env", model)

  // ---- People, over HTTPS ----

  /** One request to the machine: its status and its body, as the certificate of the folder allows. */
  const call = async (method, path, token, body) => {
    const ca = await readFile(join(folder, "gateway/tls.crt"))
    return new Promise((resolve, reject) => {
      const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }
      const request = https.request(
        `https://${machine.address}${path}`,
        { method, ca, headers, timeout: 5_000 },
        (r) => {
          let text = ""
          r.on("data", (d) => (text += d))
          r.on("end", () => resolve({ status: r.statusCode, text }))
        }
      )
      request.on("timeout", () => request.destroy(new Error(`${method} ${path}: no answer`)))
      request.on("error", reject)
      request.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  const tokens = {}
  const signIn = async (who) => {
    const answer = await fetch(`${issuer}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "console",
        username: `${who}@${who === "zed" ? "globex" : "acme"}.test`,
        password: "password",
        scope: "openid email profile"
      })
    })
    tokens[who] = (await answer.json()).id_token
  }
  const ask = (who, method, path, body) => call(method, path, tokens[who], body)
  const ok = async (...args) => {
    const { status, text } = await ask(...args)
    if (status !== 200) throw new Error(`${args[1]} ${args[2]}: ${status} ${text}`)
    return JSON.parse(text)
  }

  // ---- The installation, from nothing ----

  say(`the first release: ${await nameOf(earlier)}`)
  const first = await release(earlier)
  check(true, `release.sh brought up everything in ${first.seconds} s`)
  for (const who of ["alice", "bob", "carol", "mia", "zed"]) await signIn(who)
  const [me, stranger] = [await ok("carol", "GET", "/api/me"), await call("GET", "/api/me")]
  check(
    me.user.tenant === "acme" && stranger.status === 401,
    "a person signs in with the provider; a stranger gets nothing"
  )

  const ports = await on(machine, "ps", "--format", "{{.Names}} {{.Ports}}")
  const open = ports.split("\n").filter((l) => l.includes("->")).map((l) => l.split(" ")[0])
  check(`${open}` === "platform-control-gateway-1", `only the gateway has a port (${open})`)
  const password = await readFile(join(folder, "base/platform-password"), "utf8")
  const containers = (await on(machine, "ps", "--all", "--quiet")).split("\n")
  const shown = await on(machine, "inspect", ...containers)
  const token = /^INGEST_TOKEN=(.+)$/m.exec(await readFile(join(folder, "tenants/acme/generated.env"), "utf8"))[1]
  check(
    ![password, token, "PRIVATE KEY"].some((s) => shown.includes(s)),
    "no secret shows in what Docker says of a container"
  )
  const holdsKeys = await on(machine, "exec", "platform-control-api-1", "ls", "/settings")
  check(!/key|authority/.test(holdsKeys), `the API has no signing key (${holdsKeys.split("\n").join(", ")})`)

  // ---- An agent that orders, with a person's approval ----

  await ok("carol", "POST", "/api/integrations", {
    id: "stock",
    baseUrl: `http://${upstream}:9000`,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: {
        "/items": { get: { operationId: "listItems" } },
        "/orders": {
          post: {
            operationId: "orderItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", required: ["item"], properties: { item: { type: "string" } } }
                }
              }
            }
          }
        }
      }
    },
    operations: [
      { id: "listItems", description: "Items", classification: "internal" },
      { id: "orderItem", description: "Orders one", classification: "internal" }
    ]
  })
  await ok("carol", "POST", "/api/definitions/agents", {
    id: "stock-clerk",
    name: "Stock clerk",
    description: "Reads the stock and orders",
    riskTier: "standard",
    instructions: "Read, order, then answer.",
    tools: ["stock.listItems", "stock.orderItem"],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 10, approvalTimeoutMs: 3_600_000 },
    model: { provider: "ollama", id: "stand-in" }
  })
  for (const who of ["one", "two", "three", "four"]) {
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: `order-${who}`,
      name: `Order for ${who}`,
      agentId: "stock-clerk",
      input: { what: `order-for-${who}` },
      manual: true
    })
    const job = async () => (await ok("mia", "GET", "/api/jobs")).find((j) => j.id === `order-${who}`)
    await until("the worker serves the agent", 60, async () => (await job())?.agent)
    await until("the job is admitted", 30, async () =>
      (await ask("mia", "POST", `/api/jobs/order-${who}/admit`, {
        release: (await job()).release,
        view: ["operator", "approver"],
        edit: [],
        run: ["operator"]
      })).status === 200)
  }
  const orders = async () => (await fetch(`http://${upstream}:9000/orders`).then((r) => r.json())).map((o) => o.item)
  const waiting = async (runId) =>
    (await ok("alice", "GET", "/api/approvals?status=pending")).find((a) => a.runId === runId)
  const start = async (who) => {
    const { runId } = await ok("bob", "POST", `/api/jobs/order-${who}/run`, {})
    // It asks first and says so in its record after that: only then does it write nothing more until it is answered.
    await until(`the run for ${who} waits for its approval`, 60, async () => {
      const { run } = await ok("bob", "GET", `/api/runs/${runId}`)
      return run.status === "waiting_approval" && waiting(runId)
    })
    return runId
  }
  const approve = async (runId, who) => {
    await ok("alice", "POST", `/api/approvals/${(await waiting(runId)).id}/decision`, { approved: true })
    const run = await until(`the run for ${who} ends`, 90, async () => {
      const { run } = await ok("bob", "GET", `/api/runs/${runId}`)
      return run.outcome !== undefined && run
    })
    const made = (await orders()).filter((o) => o === who).length
    check(run.outcome === "succeeded" && made === 1, `approved, it ended ${run.outcome} and ordered ${made} time(s)`)
  }

  const one = await start("one")
  const foreign = await ask("zed", "GET", `/api/runs/${one}`)
  check(foreign.status !== 200, `another tenant does not see the run (${foreign.status})`)

  // ---- Another release, while a run waits ----

  say("another release, while a run waits for its approval")
  const upgrade = await release(next)
  check(
    upgrade.said.includes("a copy of the database first"),
    `release.sh made a copy, then replaced everything, in ${upgrade.seconds} s`
  )
  await approve(one, "one")
  const running = async () =>
    (await on(machine, "ps", "--no-trunc", "--format", "{{.Names}} {{.ID}}")).split("\n").sort()
  const replaced = async (f) => {
    const before = await running()
    await f()
    return (await running()).filter((c) => !before.includes(c)).map((c) => c.split(" ")[0])
  }
  let again
  const none = await replaced(async () => (again = await release(next)))
  check(
    none.length === 0 && !again.said.includes("a copy of"),
    `the same again replaces nothing, in ${again.seconds} s`
  )

  say("a changed setting, a changed secret, a tenant that goes")
  await mkdir(join(folder, "tenants/acme/secrets"), { recursive: true })
  await put("tenants/acme/secrets/shop", "s3cret")
  const bySecret = await replaced(() => release(next))
  const has = await on(machine, "exec", "worker-acme-worker-1", "cat", "/settings/secrets/shop")
  check(bySecret.length === 0 && has === "s3cret", "a new secret is there, and nothing was replaced")
  await put("tenants/acme/settings.env", `${model}WORKER_STEPS=50\n`)
  const bySetting = await replaced(() => release(next))
  check(`${bySetting}` === "worker-acme-worker-1", `a changed setting replaces the containers it is for (${bySetting})`)
  await put("tenants/acme/settings.env", `${model}PASSWORD=a#b\n`)
  check((await refusalOf(next)).includes("a value with # needs quotes"), "a value that Node would cut off is refused")
  await put("tenants/acme/settings.env", model)
  await tenantsAre("acme")
  const stray = await refusalOf(next)
  check(stray.includes("tenants/globex: platform/scopes.json has no such tenant"), "a folder of no tenant is refused")
  await rm(join(folder, "tenants/globex"), { recursive: true })
  await release(next)
  const left = [await on(machine, "ps", "-a", "--format", "{{.Names}}"), await on(machine, "volume", "ls", "--quiet")]
  check(
    !left[0].includes("globex") && !left[1].includes("worker-globex-settings"),
    "the worker of a tenant that is gone went, with its secrets"
  )

  say("the folder was in the wrong hands: every key and password anew")
  const credential = await readFile(join(folder, "tenants/acme/secrets/temporal"), "utf8")
  const waits = await start("two")
  for (const made of [
    "keys",
    "base",
    "platform/generated.env",
    "tenants/acme/generated.env"
  ]) {
    await rm(join(folder, made), { recursive: true })
  }
  const renewed = await release(next)
  await approve(waits, "two")
  const openedBy = (token) =>
    on(machine, "exec", "--env", `TOKEN=${token.trim()}`, "worker-acme-worker-1", "node", "-e", asksTemporal)
  const [old, now] = [
    await openedBy(credential),
    await openedBy(await readFile(join(folder, "tenants/acme/secrets/temporal"), "utf8"))
  ]
  check(
    old === "7" && now === "0",
    `in ${renewed.seconds} s; Temporal refuses the old credential (${old}) and takes the new one (${now})`
  )
  check(renewed.seconds < 120, "the old workers, which nobody lets in any more, did not hold it up")

  // ---- No copy for a day ----

  say("the copies are a day and more old")
  /** What the alarm says next: the last thing it said, once it is about `what`. */
  const alarmed = (what) =>
    until(`the alarm: ${what}`, 60, async () => {
      const last = (await (await fetch(`http://${upstream}:9000/alerts`)).json()).at(-1)
      return last?.includes(what) && last
    })
  await alarmed("are watched from now on")
  const age = "touch -d '26 hours ago' /var/lib/postgresql/data/2*.tar.gz /var/tmp/newest"
  await on(machine, "exec", "platform-base-backup-1", "sh", "-c", age)
  check(true, `people are told: ${await alarmed("was last copied 26 hours ago")}`)

  // ---- The machine is lost ----

  say("a copy is fetched, and the machine is lost")
  const four = await start("four")
  const seen = async () => ({
    one: await ok("bob", "GET", `/api/runs/${one}`),
    four: await ok("bob", "GET", `/api/runs/${four}`),
    jobs: (await ok("mia", "GET", "/api/jobs")).map((j) => [j.id, j.release, j.admission])
  })
  const before = await seen()
  const copy = (await ran(join(next, "backup.sh"), [folder, join(around, "copies")])).trim().split("\n").at(-1)
  check(true, `and that there is a new one: ${await alarmed("is copied again")}`)
  check((await refusalOf(next, "--restore", copy)).includes("there is a database"), "a copy is not put over a database")
  await docker(["rm", "--force", "--volumes", named("first")])
  machine = await kit.machine("second")
  await moveTo()
  const restored = await release(next, "--restore", copy)
  check(true, `release.sh brought up another machine from the copy in ${restored.seconds} s`)
  for (const who of ["alice", "bob", "carol", "mia"]) await signIn(who)
  const after = await seen()
  const [was, is] = [before, after].map((all) =>
    Object.entries(all).map(([what, o]) => `${what}: ${JSON.stringify(o)}`)
  )
  const other = was.flatMap((line, i) => line === is[i] ? [] : [`\n  before ${line}\n  after  ${is[i]}`])
  check(other.length === 0, `the runs, their records and the admitted jobs are as they were${other.join("")}`)
  await approve(four, "four")
  const three = await start("three")
  await approve(three, "three")
})
