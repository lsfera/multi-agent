// What the tests of an installation share (hosts-test.mjs, one-machine-test.mjs): machines, each a Docker daemon of its own
// in a container, what stands next to them, and a release that is made from this folder, pushed to a registry of the
// test's own and got from there as an operator gets one.
//
// FROM=<registry>/<path>/release:latest is the release that the new one follows; without it, or when it cannot be used, both
// are the same. PLATFORMS=linux/arm64 builds for one kind of processor only. KEEP=1 leaves everything running.
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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

/** Runs a command, and gives what it said; a failure carries that too. */
export const ran = (command, args, settings = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...settings }, stdio: ["ignore", "pipe", "pipe"] })
    let said = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (said += d))
    child.on("error", reject)
    child.on(
      "close",
      (code) => code === 0 ? resolve(said) : reject(new Error(`${command} ended with ${code}:\n${said}`))
    )
  })

export const nameOf = async (release) => /^RELEASE=(.+)$/m.exec(await readFile(join(release, "release.env"), "utf8"))[1]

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

  /** Makes a release from this folder and pushes it: `next`. `earlier` is the one it follows, if `usable` says so of it. */
  kit.releases = async (machine, usable = async () => true) => {
    say("a release made from this folder")
    const toml = join(folder, "buildkitd.toml")
    await writeFile(toml, `[registry."${kit.registry}"]\n  http = true\n`)
    await docker([
      ...["buildx", "create", "--name", named("builder"), "--driver", "docker-container"],
      ...["--driver-opt", `network=${named("net")}`, "--buildkitd-config", toml]
    ])
    const began = Date.now()
    await ran(new URL("../release/push.sh", import.meta.url).pathname, [`${kit.registry}/platform`, "next"], {
      BUILDX_BUILDER: named("builder"),
      SIGN: "off"
    })
    const next = await got(machine, `${kit.registry}/platform/release:next`, "next")
    check(
      (await nameOf(next)) === "next",
      `push.sh built and pushed it in ${Math.round((Date.now() - began) / 1000)} s`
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
    return { earlier, next }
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
