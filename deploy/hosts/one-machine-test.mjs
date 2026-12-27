#!/usr/bin/env node
// An installation on one machine, for real: a Docker daemon of its own in a container, brought up by release.sh from a
// folder that names the tenants and a sign-in provider (Dex), and nothing else. A run waits for its approval while a new
// release replaces everything. Then a copy of the database is fetched, the machine is thrown away with all that is on it,
// and another is started from the copy: the record is whole, and what waited can still be approved. Whoever ALERT_URL names
// is told when there was no copy for a day. At the end nothing happens for a while: the worker stops, and each thing that needs
// it starts it again.
//
//   node deploy/hosts/one-machine-test.mjs
//
// What FROM, PLATFORMS and KEEP do is in test-kit.mjs.
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { certificate, docker, dueDates, env, nameOf, people, ran, say, stub, test, until, upOn } from "./test-kit.mjs"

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
  await kit.stocked(machine, earlier, next)
  const release = async (from, ...more) => {
    const started = Date.now()
    const said = await ran(join(from, "release.sh"), [folder, ...more])
    return { seconds: Math.round((Date.now() - started) / 1000), said }
  }
  const refusalOf = (...args) => release(...args).then(() => "", (e) => e.message)

  // ---- The operator's folder ----

  const folder = join(around, "installation")
  for (const part of ["platform/secrets", "tenants/acme", "gateway"]) {
    await mkdir(join(folder, part), { recursive: true })
  }
  const put = (path, text) => writeFile(join(folder, path), text)
  const machineIs = (more = {}) =>
    put("machine.env", env({ DOCKER_HOST: machine.docker, ALERT_URL: `http://${upstream}:9000/alerts`, ...more }))
  const moveTo = async () => {
    await machineIs()
    await certificate(machine.address, join(folder, "gateway"))
  }
  await moveTo()
  const tenantsAre = (...tenants) =>
    put(
      "platform/scopes.json",
      JSON.stringify({
        levels: ["organization", "tenant"],
        organization: {},
        tenants: Object.fromEntries(
          tenants.map((
            t
          ) => [t, { teams: [], secrets: [], ...(t === "acme" ? { approvalsChannel: "acme-chat" } : {}) }])
        )
      })
    )
  await tenantsAre("acme", "globex")
  await put("platform/secrets/acme-chat", `http://${upstream}:9000/channel\n`)
  const directory = JSON.parse(await readFile(new URL("../compose/dev-directory.json", import.meta.url), "utf8"))
  directory.carol.groups = ["platform-team"]
  await put("platform/directory.json", JSON.stringify(directory))
  await put(
    "platform/settings.env",
    env({
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: "console",
      OIDC_USER_CLAIM: "name",
      OIDC_DIRECTORY_FILE: "/settings/directory.json",
      INSTALLATION_GROUP: "platform-team",
      CONSOLE_URL: "https://agents.example.com"
    })
  )
  const model = env({ OLLAMA_URL: `http://${upstream}:9000`, REST_INTERNAL_HOSTS: upstream })
  await put("tenants/acme/settings.env", model)

  const { admitted, ask, call, ok, signIn, ...acme } = people(issuer, folder, () => machine.address)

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
  /** Whether a secret shows in what Docker says of any container. */
  const shows = async (...secrets) => {
    const containers = (await on(machine, "ps", "--all", "--quiet")).split("\n")
    const shown = await on(machine, "inspect", ...containers)
    return secrets.some((s) => shown.includes(s))
  }
  const password = await readFile(join(folder, "base/platform-password"), "utf8")
  const token = /^INGEST_TOKEN=(.+)$/m.exec(await readFile(join(folder, "tenants/acme/generated.env"), "utf8"))[1]
  check(!(await shows(password, token, "PRIVATE KEY")), "no secret shows in what Docker says of a container")
  const holdsKeys = await on(machine, "exec", "platform-control-api-1", "ls", "/settings")
  check(!/key|authority/.test(holdsKeys), `the API has no signing key (${holdsKeys.split("\n").join(", ")})`)

  // ---- An agent that orders, with a person's approval ----

  await acme.stockClerk("carol", upstream)
  for (const who of ["one", "two", "three", "four"]) {
    await admitted("carol", "mia", { id: `order-${who}`, input: { what: `order-for-${who}` } })
  }
  const orders = async () => (await fetch(`http://${upstream}:9000/orders`).then((r) => r.json())).map((o) => o.item)
  const start = (who) => acme.startOrder("bob", "alice", `order-${who}`)
  const approve = async (runId, who) => {
    const { outcome } = await acme.approve("bob", "alice", runId)
    const made = (await orders()).filter((o) => o === who).length
    check(outcome === "succeeded" && made === 1, `approved, it ended ${outcome} and ordered ${made} time(s)`)
  }

  const one = await start("one")
  const foreign = await ask("zed", "GET", `/api/runs/${one}`)
  check(foreign.status !== 200, `another tenant does not see the run (${foreign.status})`)

  // ---- Another release, while a run waits ----

  say("another release, while a run waits for its approval")
  const upgrade = await release(next)
  const chapter = await call("GET", "/manual/approving")
  check(
    chapter.status === 200 && chapter.text.includes("<h1>Approving</h1>"),
    "the user manual is there, with no sign-in"
  )
  check(
    upgrade.said.includes("a copy of the database first"),
    `release.sh made a copy, then replaced everything, in ${upgrade.seconds} s`
  )
  // Asked for in the release before, which may not have told anybody.
  const told = await until("the channel is told of the approval", 60, async () => {
    const all = await (await fetch(`http://${upstream}:9000/channel`)).json()
    return all.find((text) => text.includes("job order-one"))
  })
  check(
    told.includes("stock.orderItem") && told.endsWith("https://agents.example.com/#/approvals"),
    `the tenant's channel is told what waits (${told.split("\n")[1]})`
  )
  await approve(one, "one")
  const everyone = await ok("carol", "GET", "/api/installation/now")
  const refused = await Promise.all(["mia", "zed"].map((who) => ask(who, "GET", "/api/installation/now")))
  check(
    `${everyone.tenants.map((t) => t.id)}` === "acme,globex" && refused.every((o) => o.status === 403),
    "whoever is in the operator's group sees every tenant's numbers, and nobody else does"
  )

  say("tool servers, for two tenants")
  const granted = Date.now()
  const [standing, others] = await Promise.all(["carol", "zed"].map((who) => dueDates(ok, who)))
  const served = (grant = standing) =>
    until("the tool server runs", 120, async () => upOn(await grant()).join() === "machine")
  await Promise.all([served(), served(others)])
  await admitted("carol", "mia", { id: "when-to-pay", agentId: "due-clerk", input: { what: "all" } })
  const usesIt = async (what) => {
    const { runId } = await ok("bob", "POST", "/api/jobs/when-to-pay/run", {})
    const { events, run } = await until("the run ends", 90, async () => {
      const detail = await ok("bob", "GET", `/api/runs/${runId}`)
      return detail.run.outcome !== undefined && detail
    })
    const answer = JSON.stringify(events.find((e) => e.kind === "tool_result")?.result)
    check(run.outcome === "succeeded" && answer.includes("2026-12-28"), `${what} (${run.outcome}: ${answer})`)
  }
  await usesIt(`it was there after ${Math.round((Date.now() - granted) / 1000)} s, and a run gets its answer from it`)
  const installers = await readFile(join(folder, "tenants/acme/secrets/installer"), "utf8")
  check(!(await shows(installers)), "the installer's credential does not show either")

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
  check(
    `${bySetting}` === "platform-tools-installer-1,platform-tools-issuer-1,worker-acme-worker-1",
    `a changed setting replaces the containers that read it (${bySetting})`
  )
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
    "the worker of a tenant that is gone went, with its secrets and its tool server"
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
  await usesIt("the tool server takes tokens of the new issuer")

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
  await until("the tool server is on this machine too", 120, () => on(machine, "inspect", "mcp-due-date-acme"))
  await served()
  await usesIt("the tool server is there without anyone granting it again")

  // ---- Nothing to do ----

  say("a worker with nothing to do stops, and starts when there is something")
  await machineIs({ WORKER_QUIET_MINUTES: "0.2" })
  const byQuiet = await replaced(() => release(next))
  check(`${byQuiet}` === "platform-tools-installer-1", `the time is the installer's to know (${byQuiet})`)
  const status = () => on(machine, "inspect", "--format", "{{.State.Status}}", "worker-acme-worker-1")
  const sleeps = () => until("the worker has stopped", 90, async () => (await status()) === "exited")
  /** From something that needs the worker until what it is needed for is there. */
  const wakes = async (what, f) => {
    await sleeps()
    const since = Date.now()
    await f()
    check((await status()) === "running", `${what}: it is there after ${((Date.now() - since) / 1000).toFixed(1)} s`)
  }
  await admitted("carol", "mia", { id: "order-five", input: { what: "order-for-five" } })
  let five
  await wakes("a run", async () => (five = await start("five")))
  // Only Temporal knows of the answer: the run was no work for anyone while it waited.
  await wakes("an approval", () => approve(five, "five"))
  await wakes("an agent that was changed", async () => {
    const clerk = async () => (await ok("carol", "GET", "/api/definitions")).agents.find((a) => a.id === "due-clerk")
    const { spec } = await clerk()
    await ok("carol", "PUT", "/api/definitions/agents/due-clerk", { ...spec, name: "Clerk of due dates" })
    await until("the agent is registered as it is now", 60, async () => (await clerk()).ready)
  })
  await sleeps()
  await machineIs({ TOOLS: "off" })
  await release(next)
  check((await status()) === "running", "where there is no installer to start it again, a worker always runs")
})
