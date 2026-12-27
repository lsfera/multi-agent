#!/usr/bin/env node
// A tenant moves from an installation that it shares with another to one of its own, and back, for real: two machines, each a
// Docker daemon of its own in a container, brought up by release.sh, and moved between by move.sh. It has a job that waits
// for a person, one on a schedule, one that a person paused and one that another system starts. What is under way ends or is
// stopped at the deadline, a change that got between the copy and the switch is noticed, the old address passes events on,
// what was left is erased, and the other tenant's runs go on all the while.
//
//   node deploy/hosts/move-test.mjs
//
// What PLATFORMS and KEEP do is in test-kit.mjs.
import { createHmac } from "node:crypto"
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { certificate, env, pause, people, ran, say, stub, test, until } from "./test-kit.mjs"

const HOOK_SECRET = "the sender's secret"

await test(async ({ folder: around, check, on, beside, ...kit }) => {
  say("two machines, a registry, a sign-in provider")
  const node =
    /^ARG NODE_IMAGE=(\S+)$/m.exec(await readFile(new URL("../images/Dockerfile", import.meta.url), "utf8"))[1]
  const [upstream, issuer] = await Promise.all([
    beside("stub", node, [], ["node", "-e", stub]),
    kit.dex(),
    kit.registries()
  ])
  const machines = await Promise.all(["shared", "own"].map(kit.machine))
  const { next } = await kit.releases(machines[0])
  await kit.stocked(machines[0], next)

  // ---- Two installations. Each trusts the other's certificate, as calls are passed on over HTTPS. ----

  const entry = { teams: [], secrets: [], hookSecrets: ["stock-hook"] }
  const directory = {
    alice: { tenant: "acme", roles: ["approver"] },
    bob: { tenant: "acme", roles: ["operator"] },
    carol: { tenant: "acme", roles: ["tenant_admin"] },
    mia: { tenant: "acme", roles: ["manager"] },
    zed: { tenant: "globex", roles: ["approver", "operator", "tenant_admin", "manager"] }
  }
  const installation = async (machine, tenants) => {
    const folder = join(around, `${machine.name}-folder`)
    const put = (path, text) => writeFile(join(folder, path), text)
    const tenantsAre = async (...names) => {
      const scopes = { levels: ["organization", "tenant"], organization: {} }
      await put(
        "platform/scopes.json",
        JSON.stringify({ ...scopes, tenants: Object.fromEntries(names.map((t) => [t, entry])) })
      )
      for (const t of names) {
        await mkdir(join(folder, "tenants", t), { recursive: true })
        await put(
          `tenants/${t}/settings.env`,
          env({ OLLAMA_URL: `http://${upstream}:9000`, REST_INTERNAL_HOSTS: upstream })
        )
      }
    }
    for (const part of ["platform/secrets", "tenants", "gateway"]) await mkdir(join(folder, part), { recursive: true })
    await put("machine.env", env({ DOCKER_HOST: machine.docker }))
    await certificate(machine.address, join(folder, "gateway"))
    await put("platform/directory.json", JSON.stringify(directory))
    await put(
      "platform/settings.env",
      env({
        OIDC_ISSUER: issuer,
        OIDC_CLIENT_ID: "console",
        OIDC_USER_CLAIM: "name",
        OIDC_DIRECTORY_FILE: "/settings/directory.json"
      })
    )
    await tenantsAre(...tenants)
    return {
      folder,
      put,
      tenantsAre,
      url: `https://${machine.address}`,
      release: () => ran(join(next, "release.sh"), [folder]),
      containers: () => on(machine, "ps", "--no-trunc", "--format", "{{.Names}} {{.ID}}"),
      sql: (query) =>
        on(machine, "exec", "platform-base-postgres-1", "psql", ...["-U", "postgres", "-d", "platform", "-tAc", query]),
      ...people(issuer, folder, () => machine.address)
    }
  }
  const shared = await installation(machines[0], ["acme", "globex"])
  const own = await installation(machines[1], ["acme"])
  await cp(join(own.folder, "gateway/tls.crt"), join(shared.folder, "platform/ca.pem"))
  await cp(join(shared.folder, "gateway/tls.crt"), join(own.folder, "platform/ca.pem"))
  await shared.put("platform/secrets/stock-hook", HOOK_SECRET)
  await shared.put(
    "tenants/acme/settings.env",
    env({ OLLAMA_URL: `http://${upstream}:9000`, REST_INTERNAL_HOSTS: upstream, WORKER_STEPS: "50" })
  )
  /** One step of a move, with how long it took. */
  const step = async (name, from, ...more) => {
    const began = Date.now()
    const said = await ran(join(next, "move.sh"), [name, "acme", from.folder, ...more])
    return { said, seconds: Math.round((Date.now() - began) / 1000) }
  }
  const refusalOf = (...args) => step(...args).then(() => "", (e) => e.message)

  say("both are installed")
  await Promise.all([shared.release(), own.release()])
  for (const place of [shared, own]) for (const who of Object.keys(directory)) await place.signIn(who)

  // ---- What the tenant does where it is, and the one beside it ----

  const every = { every: "1m", overlap: "skip" }
  const reads = { input: { what: "the stock" }, test: { expect: { answer: "done" } } }
  await shared.stockClerk("carol", upstream)
  await shared.stockClerk("zed", upstream)
  for (const who of ["kept", "left", "there", "back"]) {
    const input = { what: `order-for-${who}` }
    await shared.admitted("carol", "mia", {
      id: `order-${who}`,
      input,
      ...(who === "kept" ? { test: reads.test } : {})
    })
  }
  await shared.admitted("carol", "mia", { id: "look", ...reads, schedule: every })
  await shared.admitted("carol", "mia", { id: "asleep", ...reads, schedule: every })
  await shared.ok("mia", "POST", "/api/jobs/asleep/pause", { paused: true })
  await shared.admitted("carol", "mia", {
    id: "low",
    input: { what: "what ran out" },
    push: {
      format: "cloudevents",
      eventType: "stock.low",
      secret: "stock-hook",
      input: { sku: "string" },
      ratePerMinute: 100,
      maxConcurrent: 5
    }
  })
  await shared.admitted("zed", "zed", { id: "globex-look", ...reads })

  /** The runs of a job at a place, newest first, without those that only tried it. */
  const runsOf = async (place, job, who = "bob") =>
    (await place.ok(who, "GET", "/api/runs?limit=1000")).filter((r) => !r.trial && r.id.includes(`-${job}-`))
  /** Its schedules, as Temporal has them: "look" goes on, and a person paused "asleep". */
  const schedulesOf = async (place) => {
    const jobs = await place.ok("mia", "GET", "/api/jobs")
    const of = (id) => {
      const { schedule } = jobs.find((j) => j.id === id)
      return schedule?.paused === undefined
        ? "none"
        : schedule.paused
        ? "paused"
        : `next ${schedule.nextRuns?.length > 0}`
    }
    return `${of("look")}, ${of("asleep")}`
  }
  const AS_LEFT = "next true, paused"
  /** What another system does: tells `place` that something ran out. */
  const event = (place, id, secret = HOOK_SECRET) => {
    const body = JSON.stringify({
      ...{ specversion: "1.0", id, source: "https://shop.example", type: "stock.low" },
      data: { sku: id }
    })
    const at = String(Math.floor(Date.now() / 1000))
    const signature = createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")
    return place.call("POST", "/hooks/low", undefined, body, {
      "content-type": "application/cloudevents+json",
      "x-timestamp": at,
      "x-signature-256": `sha256=${signature}`
    })
  }
  const moveOf = async (place, who = "bob") => (await place.ok(who, "GET", "/api/me")).move
  const recordOf = async (place, id) => JSON.stringify(await place.ok("bob", "GET", `/api/runs/${id}`))

  const [kept, left] = await Promise.all(
    ["kept", "left"].map((who) => shared.startOrder("bob", "alice", `order-${who}`))
  )
  const byEvent = await event(shared, "before")
  await until("the run of the event", 60, async () => (await runsOf(shared, "low"))[0]?.outcome === "succeeded")
  const planned = await schedulesOf(shared)
  check(
    byEvent.status === 202 && planned === AS_LEFT,
    `it works where it is: by hand, on a schedule (${planned}) and by an event (${byEvent.status})`
  )

  /** The other tenant works all the while: a run every other second, for as long as the move takes. */
  const other = { going: true, started: [] }
  const working = (async () => {
    while (other.going) {
      other.started.push(
        await shared.ask("zed", "POST", "/api/jobs/globex-look/run", {}).then((r) => r, (e) => ({ text: e.message }))
      )
      await pause(2_000)
    }
  })()

  // ---- The plan ----

  say("the plan")
  const first = (await step("plan", shared, own.folder)).said
  const named = [
    /the secret stock-hook has no value/,
    /its worker's setting WORKER_STEPS/,
    /\b([2-9]|\d\d+) runs were under way/ // the two that wait for a person, and those that the schedule has just started
  ]
  const unnamed = named.filter((what) => !what.test(first))
  check(unnamed.length === 0, `names what is not there yet${unnamed.length ? `, but not: ${unnamed}\n${first}` : ""}`)
  await own.put("platform/secrets/stock-hook", HOOK_SECRET)
  await own.release()
  const second = (await step("plan", shared, own.folder)).said
  check(!second.includes("stock-hook") && second.includes("acme can come here"), "and no more once it is")
  const images = await readFile(join(next, "release.env"), "utf8")
  await own.put("release.env", images.replace(/^API_IMAGE=.*$/m, `API_IMAGE=${/^WORKER_IMAGE=(.*)$/m.exec(images)[1]}`))
  const differs = await refusalOf("plan", shared, own.folder)
  check(differs.includes("runs another release than this one"), "an installation of another release is refused")
  await rm(join(own.folder, "release.env"))

  // ---- The pause ----

  say("a pause of one minute")
  const pausing = step("pause", shared, "1")
  await until("people are told", 30, async () => (await moveOf(shared))?.state === "paused")
  const [byHand, bySender] = [await shared.ask("bob", "POST", "/api/jobs/look/run", {}), await event(shared, "during")]
  check(
    byHand.status === 409 && bySender.status === 503,
    `nothing starts, by hand (${byHand.status}) or by an event, which its sender tries again (${bySender.status})`
  )
  const done = await shared.approve("bob", "alice", kept)
  check(done.outcome === "succeeded", `what waited for a person can still be approved: it ended ${done.outcome}`)
  const paused = await pausing
  check(
    paused.said.includes(left) && !paused.said.includes(kept),
    `after ${paused.seconds} s what had not ended was stopped, and is named`
  )
  const meanwhile = await schedulesOf(shared)
  await step("resume", shared)
  const resumed = await schedulesOf(shared)
  check(
    meanwhile === "none, none" && resumed === AS_LEFT,
    `its schedules were away (${meanwhile}), and are back as they were (${resumed})`
  )

  // ---- The move ----

  say("the move")
  await step("pause", shared, "0")
  const before = { kept: await recordOf(shared, kept), left: await recordOf(shared, left) }
  const copied = await step("copy", shared, own.folder)
  const tried = ["ok job look", "ok job order-kept"].filter((what) => !copied.said.includes(what))
  check(
    tried.length === 0,
    `copied in ${copied.seconds} s, and its jobs were tried there${
      tried.length ? `, but not ${tried}\n${copied.said}` : ""
    }`
  )
  const lying = await readdir(join(shared.folder, "moves"))
  check(!lying.some((f) => /\.(age|key)$/.test(f)), `neither its data nor a key lies about (${lying.join(", ")})`)
  await shared.sql("INSERT INTO tenant_settings VALUES ('acme', true, 777, true)")
  const changed = await refusalOf("switch", shared, own.folder, own.url)
  check(
    changed.includes("tenant_settings") && (await moveOf(shared)).state === "paused",
    `what changed after the copy is noticed, and it stays: ${changed.trim().split("\n").at(-1)}`
  )
  await step("copy", shared, own.folder)
  const switched = await step("switch", shared, own.folder, own.url)
  const [there, here] = [await moveOf(own), await moveOf(shared)]
  check(there === undefined && here.to === own.url, `switched in ${switched.seconds} s: people are told where it is`)
  const after = { kept: await recordOf(own, kept), left: await recordOf(own, left) }
  check(after.kept === before.kept && after.left === before.left, "what its runs did is there, to the letter")
  check((await own.ok("carol", "GET", "/api/settings")).amountCap === 777, "with the change that was made last")
  const looked = new Set((await runsOf(own, "look")).map((r) => r.id))
  const taken = await schedulesOf(own)
  check(taken === AS_LEFT, `its schedules are there as people had left them (${taken})`)
  const passed = await event(shared, "after")
  const wrong = await event(shared, "forged", "another secret")
  const arrived = passed.status === 202 &&
    await until("the run of the event", 60, async () => (await runsOf(own, "low")).length === 2)
  check(arrived && wrong.status === 401, `an event for the old address starts a run there; a forged one does not`)
  const ordered = await own.startOrder("bob", "alice", "order-there")
  check((await own.approve("bob", "alice", ordered)).outcome === "succeeded", "an order is approved there")
  await until(
    "its schedule starts a run there",
    90,
    async () => (await runsOf(own, "look")).some((r) => !looked.has(r.id) && r.outcome === "succeeded")
  )
  check((await runsOf(own, "asleep")).length === 0, "its schedule starts a run there, and the paused one none")
  const frozen = await shared.ask("bob", "POST", "/api/jobs/look/run", {})
  check(frozen.status === 409, `nothing starts any more where it was (${frozen.status})`)

  // ---- What the other tenant saw ----

  other.going = false
  await working
  const asked = other.started.length
  const seen = await until("the other tenant's runs end", 60, async () => {
    const runs = await runsOf(shared, "globex-look", "zed")
    return runs.length >= asked && runs.every((r) => r.outcome !== undefined) && runs
  }).catch(() => [])
  const failed = [
    ...other.started.filter((r) => r.status !== 200).map((r) => r.text),
    ...seen.filter((r) => r.outcome !== "succeeded").map((r) => r.outcome)
  ]
  check(
    seen.length === asked && failed.length === 0,
    `the other tenant started ${asked} runs meanwhile, and all succeeded${failed.length ? `, but ${failed}` : ""}`
  )

  // ---- What was left ----

  say("what was left is erased")
  check((await refusalOf("erase", shared)).includes("take acme out of"), "not while the tenant is in the folder")
  await shared.tenantsAre("globex")
  await rm(join(shared.folder, "tenants/acme"), { recursive: true })
  await shared.release()
  const erased = (await step("erase", shared)).said
  const tables = await shared.sql(
    "SELECT string_agg(table_name, ' ') FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant'"
  )
  /** The tables that still name a tenant. */
  const rows = async (tenant) => {
    const all = tables.split(" ").sort()
    const counts = await Promise.all(
      all.map((t) => shared.sql(`SELECT count(*) FROM ${t} WHERE tenant = '${tenant}'`))
    )
    return all.filter((_, i) => counts[i] !== "0")
  }
  const of = { acme: await rows("acme"), globex: await rows("globex") }
  check(
    `${of.acme}` === "tenant_erasures,tenant_moves" && of.globex.includes("runs"),
    `only that it was here and what was deleted is still there (${of.acme.join(", ")}); the other tenant has its own`
  )
  check(erased.includes("deleted agents-acme in Temporal"), "its runs in Temporal went too")
  check((await event(shared, "late")).status === 404, "an event for the old address finds nobody any more")

  // ---- The way back ----

  say("the way back")
  await shared.tenantsAre("acme", "globex")
  await shared.release()
  await step("plan", own, shared.folder)
  await step("pause", own, "0")
  const atOwn = { kept: await recordOf(own, kept), there: await recordOf(own, ordered) }
  await step("copy", own, shared.folder)
  await step("switch", own, shared.folder, shared.url)
  const returned = { kept: await recordOf(shared, kept), there: await recordOf(shared, ordered) }
  check(returned.kept === atOwn.kept && returned.there === atOwn.there, "it has all it had, and what it did meanwhile")
  const again = await shared.startOrder("bob", "alice", "order-back")
  check((await shared.approve("bob", "alice", again)).outcome === "succeeded", "and works again where it began")
  const returnedTo = await schedulesOf(shared)
  check(returnedTo === AS_LEFT, `with its schedules (${returnedTo})`)
})
