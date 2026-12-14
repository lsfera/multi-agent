import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

// The built image, run as a runtime should run it: hardened, on a network with no way out, next to a stand-in model.
// Needs Docker and the image:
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

const suffix = randomUUID().slice(0, 8)
const network = `box-test-${suffix}`
const model = `box-test-model-${suffix}`
const box = `box-test-box-${suffix}`

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim()

// Also the client: it is on the network, and nothing outside is.
const STAND_IN = `require("node:http").createServer((request, response) => {
  response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { content: "",
    tool_calls: [{ function: { name: "stock__listItems", arguments: "{}" } }] } }] }))
}).listen(11434)`

const ask = async (path: string, body?: unknown) => {
  const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }
  const script = `fetch("http://box:8080${path}", ${JSON.stringify(init)})
    .then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.json() })))`
  return JSON.parse(await docker("exec", model, "node", "-e", script)) as { status: number; body: unknown }
}

describe.skipIf(!image)("the box image", () => {
  beforeAll(async () => {
    await docker("network", "create", "--internal", network)
    await docker(
      ...["run", "-d", "--name", model, "--network", network, "--network-alias", "model"],
      ...["node:26-trixie-slim", "node", "-e", STAND_IN]
    )
    await docker(
      ...["run", "-d", "--name", box, "--network", network, "--network-alias", "box", ...HARDENED],
      ...["-e", "MODEL_PROVIDER=ollama", "-e", "MODEL_URL=http://model:11434/v1", image!]
    )
    for (let second = 0;; second++) {
      try {
        await ask("/ping")
        return
      } catch (e) {
        if (second === 30) throw new Error(`the box did not answer: ${await docker("logs", box)}`, { cause: e })
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
  }, 180_000)
  afterAll(async () => {
    await docker("rm", "-f", box, model).catch(() => undefined)
    await docker("network", "rm", network).catch(() => undefined)
  }, 60_000)

  it("serves an invocation under the hardened settings", async () => {
    const answer = await ask("/invocations", {
      spec: {
        id: "stock-assistant",
        name: "Stock assistant",
        description: "Answers questions about stock",
        riskTier: "standard",
        instructions: "Answer from the tools.",
        tools: ["stock.listItems"],
        output: { answer: { type: "string", description: "The answer" } },
        limits: { maxSteps: 4, approvalTimeoutMs: 1000 },
        model: { provider: "ollama", id: "stand-in" }
      },
      tools: [{
        name: "stock.listItems",
        description: "Items",
        sideEffect: "read",
        classification: "internal",
        capability: "stock.read",
        parameters: {}
      }],
      input: { question: "What is out?" },
      step: 0,
      history: []
    })
    expect(answer).toMatchObject({ status: 200, body: { proposal: { type: "tool", tool: "stock.listItems" } } })
  }, 60_000)

  it("has no shell, does not run as root, and starts Node with its limits", async () => {
    await expect(docker("run", "--rm", "--entrypoint", "/bin/sh", image!, "-c", "true")).rejects.toThrow()
    const config = JSON.parse(await docker("image", "inspect", "-f", "{{json .Config}}", image!)) as {
      User: string
      Entrypoint: string[]
    }
    expect(config.User).toBe("65532:65532")
    expect(config.Entrypoint).toContain("--permission")
  }, 60_000)

  it("cannot reach anything outside an internal network", async () => {
    const script = `fetch("http://1.1.1.1", { signal: AbortSignal.timeout(10_000) })
      .then(() => console.log("reached"), () => console.log("no way out"))`
    // The same request from an ordinary network, so that a machine with no internet cannot pass this by itself.
    expect(await docker("run", "--rm", "--entrypoint", "/usr/local/bin/node", image!, "-e", script)).toBe("reached")
    expect(await docker("exec", box, "/usr/local/bin/node", "-e", script)).toBe("no way out")
  }, 60_000)
})
