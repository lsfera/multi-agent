import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Drive, itKeepsTheContract } from "./conformance"

// A built image, run as a runtime should run it: hardened, on a network with no way out, next to a stand-in model. Any
// image that claims to be a box has to pass, however it is written. Needs Docker and the image:
//   docker build -f apps/box/Dockerfile -t agent-box .
//   BOX_IMAGE=agent-box pnpm --filter @agent-platform/box test

const image = process.env.BOX_IMAGE
const HARDENED = [
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=64",
  "--memory=256m",
  "--cpus=1"
]
const SETTINGS = ["-e", "MODEL_PROVIDER=ollama", "-e", "MODEL_URL=http://model:11434/v1"]
// Runs the stand-in model and the client. It is on the network, and nothing outside is.
const HELPER = "node:26-trixie-slim"
const HARNESS = readFileSync(new URL("./harness.cjs", import.meta.url), "utf8")

const suffix = randomUUID().slice(0, 8)
const network = `box-test-${suffix}`
const model = `box-test-model-${suffix}`
const box = `box-test-box-${suffix}`
const other = `box-test-other-${suffix}`

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim()

const drive: Drive = async (exchange) => {
  const script = `${HARNESS}
    drive("http://127.0.0.1:11434", "http://box:8080", JSON.parse(require("fs").readFileSync(0, "utf8")))
      .then((outcome) => console.log(JSON.stringify(outcome)))`
  const running = promisify(execFile)("docker", ["exec", "-i", model, "node", "-e", script])
  running.child.stdin!.end(JSON.stringify(exchange))
  return JSON.parse((await running).stdout)
}

/** Waits until the box of this name answers its health check, from inside the network. */
const healthy = async (name: string, port: number) => {
  const script = `fetch("http://${name}:${port}/ping").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`
  for (let second = 0;; second++) {
    try {
      return await docker("exec", model, "node", "-e", script)
    } catch (e) {
      if (second === 30) throw new Error(`${name} did not answer on ${port}`, { cause: e })
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

const config = async () =>
  JSON.parse(await docker("image", "inspect", "-f", "{{json .Config}}", image!)) as {
    User?: string
    Entrypoint?: string[]
  }

describe.skipIf(!image)("the box image", () => {
  beforeAll(async () => {
    await docker("network", "create", "--internal", network)
    await docker(
      ...["run", "-d", "--name", model, "--network", network, "--network-alias", "model"],
      ...[HELPER, "node", "-e", `${HARNESS}\nstandIn().listen(11434)`]
    )
    await docker(
      ...["run", "-d", "--name", box, "--network", network, "--network-alias", "box", ...HARDENED],
      ...[...SETTINGS, image!]
    )
    await healthy("box", 8080)
  }, 180_000)
  afterAll(async () => {
    await docker("rm", "-f", box, other, model).catch(() => undefined)
    await docker("network", "rm", network).catch(() => undefined)
  }, 60_000)

  itKeepsTheContract(() => drive, 60_000)

  it("has no shell and does not run as root", async () => {
    await expect(docker("run", "--rm", "--entrypoint", "/bin/sh", image!, "-c", "true")).rejects.toThrow()
    expect((await config()).User ?? "").not.toMatch(/^(|0|root)(:|$)/)
  }, 60_000)

  it("does not start without its settings", async () => {
    for (const settings of [[], SETTINGS.slice(0, 2), SETTINGS.slice(2)]) {
      try {
        await docker("run", "-d", "--name", other, "--network", network, ...HARDENED, ...settings, image!)
        expect(await docker("wait", other)).not.toBe("0")
      } finally {
        await docker("rm", "-f", other)
      }
    }
  }, 60_000)

  it("listens where PORT says, and stops cleanly when asked", async () => {
    await docker(
      ...["run", "-d", "--name", other, "--network", network, "--network-alias", "other", ...HARDENED],
      ...[...SETTINGS, "-e", "PORT=9090", image!]
    )
    await healthy("other", 9090)
    await docker("stop", "-t", "10", other)
    expect(await docker("inspect", "-f", "{{.State.ExitCode}}", other)).toBe("0")
  }, 60_000)

  // What only holds for the image of this repository, which is Node.
  describe("when it runs Node", () => {
    const node = async () => {
      const [first] = (await config()).Entrypoint ?? []
      return first?.endsWith("/node") ? first : undefined
    }

    it("starts it with its limits", async (test) => {
      if (!(await node())) return test.skip()
      expect((await config()).Entrypoint).toContain("--permission")
    }, 60_000)

    it("cannot reach anything outside an internal network", async (test) => {
      const binary = await node()
      if (!binary) return test.skip()
      const script = `fetch("http://1.1.1.1", { signal: AbortSignal.timeout(10_000) })
        .then(() => console.log("reached"), () => console.log("no way out"))`
      // The same request from an ordinary network, so that a machine with no internet cannot pass this by itself.
      expect(await docker("run", "--rm", "--entrypoint", binary, image!, "-e", script)).toBe("reached")
      expect(await docker("exec", box, binary, "-e", script)).toBe("no way out")
    }, 60_000)
  })
})
