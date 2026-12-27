// What the tests of an installation share (hosts-test.mjs, one-machine-test.mjs, move-test.mjs): machines, each a Docker daemon of its own
// in a container, what stands next to them, and a release that is made from this folder, pushed to a registry of the
// test's own and got from there as an operator gets one.
//
// FROM=<registry>/<path>/release:latest is the release that the new one follows; without it, or when it cannot be used, both
// are the same. PLATFORMS=linux/arm64 builds for one kind of processor only. KEEP=1 leaves everything running.
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import https from "node:https"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const DIND = "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c"
const REGISTRY = "registry:3.1.5@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586"
const DEX = "ghcr.io/dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab"

export const pause = (ms) => new Promise((r) => setTimeout(r, ms))
export const until = async (what, seconds, f) => {
  const end = Date.now() + seconds * 1000
  for (;;) {
    const got = await Promise.resolve().then(f).catch(() => undefined)
    if (got) return got
    if (Date.now() > end) throw new Error(`${what}: not within ${seconds} s`)
    await pause(500)
  }
}
export const say = (what) => console.log(`== ${what}`)
export const env = (settings) => Object.entries(settings).map(([k, v]) => `${k}=${v}`).join("\n") + "\n"
export const docker = async (args, options = {}) =>
  (await promisify(execFile)("docker", args, { maxBuffer: 1 << 26, ...options })).stdout.trim()
export const openssl = (args) => promisify(execFile)("openssl", args)
/** A certificate for an address, and its key. */
export const certificate = (address, folder) =>
  openssl([
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2"],
    ...["-keyout", join(folder, "tls.key"), "-out", join(folder, "tls.crt")],
    ...["-subj", "/CN=platform", "-addext", `subjectAltName=IP:${address}`]
  ])

/** Runs a command, and gives what it said; a failure carries that too. `hears` is told all it said so far, each time it says more. */
export const ran = (command, args, settings = {}, hears = () => {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...settings }, stdio: ["ignore", "pipe", "pipe"] })
    let said = ""
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (d) => {
        said += d
        hears(said)
      })
    }
    child.on("error", reject)
    child.on(
      "close",
      (code) => code === 0 ? resolve(said) : reject(new Error(`${command} ended with ${code}:\n${said}`))
    )
  })

export const nameOf = async (release) => /^RELEASE=(.+)$/m.exec(await readFile(join(release, "release.env"), "utf8"))[1]

// ---- What an agent works with, and people, in an installation on one machine ----

/**
 * The model and the API of one agent: it reads the stock, then orders if its input says for whom, which a person must
 * approve, then ends. An agent with the tool `due-date` asks that one instead. GET /orders tells the orders, GET /alerts
 * what the alarm of the copies said, and GET /channel what the chat channel of approvals was told.
 */
export const stub = `
const http = require("node:http")
const orders = []
const said = { "/alerts": [], "/channel": [] }
http.createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (said[request.url] && request.method === "POST") said[request.url].push(JSON.parse(body).text)
    if (said[request.url]) return response.end(JSON.stringify(said[request.url]))
    if (request.url.startsWith("/orders") && request.method === "POST") orders.push(JSON.parse(body))
    if (request.url.startsWith("/orders")) return response.end(JSON.stringify(orders))
    if (request.method === "GET") return response.end(JSON.stringify([{ id: "I-1", count: 0 }]))
    const { messages, tools } = JSON.parse(body)
    const user = messages[1].content
    const done = user.split(/kind="tool_result/).length - 1
    const who = /order-for-(\\w+)/.exec(user)?.[1]
    const due = tools.map((t) => t.function.name).find((name) => name.startsWith("due-date"))
    const steps = [
      ...(due ? [[due, { invoice_date: "2026-11-25", days: 30, country: "IT" }]] : [["stock__listItems", {}]]),
      ...(who ? [["stock__orderItem", { item: who }]] : []),
      ["finish_run", { answer: "done" }]
    ]
    const [name, args] = steps[done]
    response.end(JSON.stringify({ choices: [{
      finish_reason: "tool_calls",
      message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
    }] }))
  })
}).listen(9000)`

/**
 * An agent with a tool server of the catalog, which a tenant admin grants: `due-date`, that wants a token from whoever calls it.
 * `ok` makes a request as someone. Gives how the server stands, on each machine too.
 */
export const dueDates = async (ok, admin) => {
  const plugin = async () => (await ok(admin, "GET", "/api/plugins")).find((p) => p.id === "due-date")
  await ok(admin, "POST", "/api/plugins/due-date/grant", {
    entryHash: (await plugin()).hash,
    tools: ["due-date.payment_due"],
    reason: "to see it run"
  })
  await ok(admin, "POST", "/api/definitions/agents", {
    id: "due-clerk",
    name: "Due date clerk",
    description: "Says when to pay",
    riskTier: "standard",
    instructions: "Work out the day, then answer.",
    tools: ["due-date.payment_due"],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 20, approvalTimeoutMs: 60_000 },
    model: { provider: "ollama", id: "stand-in" }
  })
  return async () => (await plugin()).grant ?? {}
}
/** The machines on which a server is up, by a grant. */
export const upOn = (grant) =>
  (grant.hosts ?? []).filter((h) => h.phase === "ready" && h.healthy && !h.away).map((h) => h.host).sort()

/**
 * People at an installation, over HTTPS as the certificate in its folder allows, signed in by Dex. `address` is asked each
 * time, as a machine may be replaced.
 */
export const people = (issuer, folder, address) => {
  const tokens = {}
  /** One request: its status and its body. */
  const call = async (method, path, token, body, more = {}) => {
    const ca = await readFile(join(folder, "gateway/tls.crt"))
    return new Promise((resolve, reject) => {
      const headers = {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...more
      }
      const request = https.request(`https://${address()}${path}`, { method, ca, headers, timeout: 5_000 }, (r) => {
        let text = ""
        r.on("data", (d) => (text += d))
        r.on("end", () => resolve({ status: r.statusCode, text }))
      })
      request.on("timeout", () => request.destroy(new Error(`${method} ${path}: no answer`)))
      request.on("error", reject)
      request.end(body === undefined || typeof body === "string" ? body : JSON.stringify(body))
    })
  }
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

  /** The API and the agent of `stub`, made by a tenant admin. */
  const stockClerk = async (admin, upstream) => {
    await ok(admin, "POST", "/api/integrations", {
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
    await ok(admin, "POST", "/api/definitions/agents", {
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
  }
  /** Makes a job of that agent, and has a manager admit it once a worker serves the agent. */
  const admitted = async (admin, manager, job) => {
    await ok(admin, "POST", "/api/definitions/jobs", { name: job.id, agentId: "stock-clerk", manual: true, ...job })
    const view = async () => (await ok(manager, "GET", "/api/jobs")).find((j) => j.id === job.id)
    await until(`a worker serves the agent of ${job.id}`, 60, async () => (await view())?.agent)
    await until(`${job.id} is admitted`, 30, async () =>
      (await ask(manager, "POST", `/api/jobs/${job.id}/admit`, {
        release: (await view()).release,
        view: ["operator", "approver"],
        edit: ["manager"],
        run: ["operator"]
      })).status === 200)
  }
  /** The approval that a run waits for, if it does. */
  const waiting = async (approver, runId) =>
    (await ok(approver, "GET", "/api/approvals?status=pending")).find((a) => a.runId === runId)
  /** Starts a job that orders, and gives its run once it waits for its approval. */
  const startOrder = async (operator, approver, job) => {
    const { runId } = await ok(operator, "POST", `/api/jobs/${job}/run`, {})
    // It asks first and says so in its record after that: only then does it write nothing more until it is answered.
    await until(`the run of ${job} waits for its approval`, 60, async () => {
      const { run } = await ok(operator, "GET", `/api/runs/${runId}`)
      return run.status === "waiting_approval" && waiting(approver, runId)
    })
    return runId
  }
  /** Approves what a run waits for, and gives the run once it has ended. */
  const approve = async (operator, approver, runId) => {
    const { id } = await waiting(approver, runId)
    await ok(approver, "POST", `/api/approvals/${id}/decision`, { approved: true })
    return until(`${runId} ends`, 90, async () => {
      const { run } = await ok(operator, "GET", `/api/runs/${runId}`)
      return run.outcome !== undefined && run
    })
  }
  return { call, signIn, ask, ok, stockClerk, admitted, startOrder, approve }
}

/** Runs `main` with a network and a folder of its own, and removes both and all that is on them after it. */
export const test = async (main) => {
  const id = randomBytes(3).toString("hex")
  const named = (what) => `hosts-${id}-${what}`
  const folder = await mkdtemp(join(tmpdir(), "hosts-test-"))
  const machines = []
  let joined = false
  let failed = 0

  const check = (ok, what) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
    if (!ok) failed++
  }
  const on = (host, ...args) => docker(args, { env: { ...process.env, DOCKER_HOST: host.docker } })
  const addressOf = (name) =>
    docker(["inspect", named(name), "--format", `{{(index .NetworkSettings.Networks "${named("net")}").IPAddress}}`])
  /** A container next to the machines; gives its address. */
  const beside = async (name, image, options = [], command = []) => {
    await docker([
      ...["run", "--detach", "--name", named(name), "--network", named("net")],
      ...[...options, image, ...command]
    ])
    return addressOf(name)
  }

  const kit = { id, named, folder, check, on, beside }

  /** The registry, and one that keeps what is pulled from Docker's own, as each machine starts with nothing. */
  kit.registries = async () => {
    const [own, hub] = await Promise.all([
      beside("registry", REGISTRY),
      beside("hub", REGISTRY, ["--env", "REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io"])
    ])
    kit.registry = `${own}:5000`
    kit.hub = `${hub}:5000`
  }
  /**
   * Has the registry say nothing, as at the end of a line that breaks, while `f` runs a release. It answers again once `f` hears
   * that a download is tried again. Gives how many were.
   */
  kit.silent = async (f) => {
    let back
    let tries = 0
    await docker(["pause", named("registry")])
    const answers = () => (back ??= docker(["unpause", named("registry")]))
    try {
      await f((said) => {
        tries = said.split("is tried again in").length - 1
        if (tries > 0) answers()
      })
    } finally {
      await answers()
    }
    return tries
  }
  kit.machine = async (name) => {
    const machine = { name, address: "", docker: "" }
    machines.push(machine)
    machine.address = await beside(
      name,
      DIND,
      ["--privileged", "--hostname", name, "--env", "DOCKER_TLS_CERTDIR="],
      [
        "dockerd",
        "--host=unix:///var/run/docker.sock",
        "--host=tcp://0.0.0.0:2375",
        "--tls=false",
        `--insecure-registry=${kit.registry}`,
        `--insecure-registry=${kit.hub}`,
        `--registry-mirror=http://${kit.hub}`
      ]
    )
    machine.docker = `tcp://${machine.address}:2375`
    await until(`Docker on ${name}`, 60, () => on(machine, "info"))
    return machine
  }

  /** Dex with the accounts of the Compose stand-in, all of them with the password "password". Gives its issuer. */
  kit.dex = async () => {
    const config = await readFile(new URL("../compose/dex.yaml", import.meta.url), "utf8")
    const address = await beside(
      "dex",
      DEX,
      ["--entrypoint", "sh"],
      ["-c", "while [ ! -f /tmp/dex.yaml ]; do sleep 0.2; done; exec dex serve /tmp/dex.yaml"]
    )
    const issuer = `http://${address}:5556/dex`
    await writeFile(join(folder, "dex.yaml"), config.replace(/^issuer: .*$/m, `issuer: ${issuer}`), { mode: 0o644 })
    await docker(["cp", "--quiet", join(folder, "dex.yaml"), `${named("dex")}:/tmp/dex.yaml`])
    await until("Dex", 30, () => fetch(`${issuer}/.well-known/openid-configuration`).then((r) => r.ok))
    return issuer
  }

  /** The files of a release, in a folder of their own, by the Docker of a machine. */
  const got = async (machine, what, name) => {
    const to = join(folder, "releases", name)
    await mkdir(to, { recursive: true })
    const get = `docker --host ${machine.docker} run --rm --quiet ${what} | tar -x -C ${to}`
    await ran("bash", ["-o", "pipefail", "-c", get])
    return to
  }

  /**
   * Makes a release from this folder and pushes it: `next`. `earlier` is the one it follows, if `usable` says so of it; else
   * they are the `same`, and a machine that has the one has nothing to download for the other.
   */
  kit.releases = async (machine, usable = async () => true) => {
    say("a release made from this folder")
    const toml = join(folder, "buildkitd.toml")
    await writeFile(toml, `[registry."${kit.registry}"]\n  http = true\n`)
    await docker([
      ...["buildx", "create", "--name", named("builder"), "--driver", "docker-container"],
      ...["--driver-opt", `network=${named("net")}`, "--buildkitd-config", toml]
    ])
    const began = Date.now()
    const push = (settings = {}, ...name) =>
      ran(new URL("../release/push.sh", import.meta.url).pathname, [`${kit.registry}/platform`, ...name], {
        BUILDX_BUILDER: named("builder"),
        SIGN: "off",
        ...settings
      })
    await push({}, "next")
    const next = await got(machine, `${kit.registry}/platform/release:next`, "next")
    check(
      (await nameOf(next)) === "next",
      `push.sh built and pushed it in ${Math.round((Date.now() - began) / 1000)} s`
    )
    const its = `${kit.registry}/platform/release:next`
    const pushed = await docker(["buildx", "imagetools", "inspect", "--builder", named("builder"), "--raw", its])
    check(
      /^What you install from/.test(JSON.parse(pushed).annotations?.["org.opencontainers.image.description"]),
      "and it says what it is"
    )
    const without = (why) => {
      const warning = process.env.GITHUB_ACTIONS ? "::warning::" : "     "
      console.log(`${warning}${process.env.FROM} ${why}, so no upgrade is tried: both releases are this one`)
    }
    let earlier
    if (process.env.FROM) {
      earlier = await got(machine, process.env.FROM, "earlier").catch((e) => {
        // GitHub's registry says "denied" for what does not exist, as for what is private: so it is said aloud.
        if (!/not found|denied/.test(e.message)) throw e
        without("cannot be pulled")
      })
      if (earlier && !(await usable(earlier))) earlier = without("does not know this kind of installation")
    }
    if (!earlier) {
      earlier = join(folder, "releases", "same")
      await cp(next, earlier, { recursive: true })
      await writeFile(
        join(earlier, "release.env"),
        (await readFile(join(next, "release.env"), "utf8")).replace("=next", "=earlier")
      )
    }
    return { earlier, next, push, same: earlier.endsWith("/same") }
  }

  /**
   * Has `kit.hub` keep what these releases take from Docker's own registry, while nothing else is downloaded: it answers for a
   * layer only once it has the whole of it, and a machine waits 30 s for that. On a slow line that is not enough when the
   * machines get the rest of a release at the same time. The machine that asks is left without them, as the others are.
   */
  kit.stocked = async (machine, ...releases) => {
    const said = (await Promise.all(releases.map((r) => readFile(join(r, "release.env"), "utf8")))).join("\n")
    const images = new Set([...said.matchAll(/^\w+_IMAGE=(.+)$/gm)].map((m) => m[1]))
    // What begins with a host's name comes from there.
    const its = [...images].filter((image) => !/^[^/]*[.:][^/]*\//.test(image))
    for (const image of its) {
      await until(`${image} is here`, 300, () => on(machine, "pull", "--quiet", image).then(() => true))
    }
    await on(machine, "rmi", ...its)
  }

  const logs = async () => {
    for (const m of machines) {
      const all = await on(m, "ps", "-a", "--format", "{{.Names}} ({{.Status}})").catch(() => "")
      for (const c of all.split("\n").filter(Boolean)) {
        const said = await promisify(execFile)("docker", ["logs", "--tail", "25", c.split(" ")[0]], {
          env: { ...process.env, DOCKER_HOST: m.docker }
        }).then((r) => r.stdout + r.stderr, () => "")
        console.log(`--- ${m.name}: ${c}\n${said}`)
      }
    }
  }

  try {
    await docker(["network", "create", named("net")])
    // In a dev container this process is on another network than the machines.
    joined = await docker(["network", "connect", named("net"), hostname()]).then(() => true, () => false)
    await main(kit)
  } catch (e) {
    check(false, e instanceof Error ? e.message : String(e))
  }
  if (failed > 0) await logs()
  if (process.env.KEEP) console.log(`left running: docker ps --filter name=${named("")}; the folder is ${folder}`)
  else {
    const all = await docker(["ps", "--all", "--quiet", "--filter", `name=^${named("")}`]).catch(() => "")
    if (all) await docker(["rm", "--force", "--volumes", ...all.split("\n")]).catch(() => "")
    await docker(["buildx", "rm", "--force", named("builder")]).catch(() => "")
    if (joined) await docker(["network", "disconnect", named("net"), hostname()]).catch(() => "")
    await docker(["network", "rm", named("net")]).catch(() => "")
    await rm(folder, { recursive: true, force: true })
  }
  console.log(failed === 0 ? "all ok" : `${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}
