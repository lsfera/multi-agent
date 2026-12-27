import { type ChildProcess, spawn } from "node:child_process"
import { Agent, request } from "node:http"
import { createServer } from "node:net"
import { afterEach, describe, expect, it } from "vitest"

// The real server process, stopped by the real signal: it says it is not ready while it drains, and only then closes.
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

let child: ChildProcess | undefined
afterEach(() => void child?.kill("SIGKILL"))

const status = async (url: string) => {
  try {
    return (await fetch(url)).status
  } catch {
    return undefined // refused: nothing listens
  }
}

describe("stopping the API process", () => {
  it("is stopped at once by a second signal, however long the drain", async () => {
    const port = await freePort()
    const { TEMPORAL_ADDRESS: _t, DATABASE_URL: _d, OIDC_ISSUER: _o, ...env } = process.env
    child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: { ...env, AUTH_MODE: "dev", PORT: String(port), HOOK_PORT: String(await freePort()), DRAIN_SECONDS: "60" },
      stdio: "ignore"
    })
    const exited = new Promise<number | null>((resolve) => child!.once("exit", (code) => resolve(code)))
    for (let i = 0; i < 150 && (await status(`http://127.0.0.1:${port}/readyz`)) !== 200; i++) await pause(200)
    child.kill("SIGTERM")
    await pause(300)
    expect(await status(`http://127.0.0.1:${port}/readyz`)).toBe(503) // draining
    const second = Date.now()
    child.kill("SIGTERM")
    expect(await exited).toBe(0)
    expect(Date.now() - second).toBeLessThan(10_000)
  }, 60_000)

  it("fails readiness at once, keeps answering while it drains, and exits when the drain is over", async () => {
    const port = await freePort()
    const hookPort = await freePort()
    // In-memory store and recording controller: the process under test is the server, not its backing services.
    const { TEMPORAL_ADDRESS: _t, DATABASE_URL: _d, OIDC_ISSUER: _o, ...env } = process.env
    // Node itself, with tsx loaded: no wrapper process that passes the signal on (and so could deliver it twice).
    child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: { ...env, AUTH_MODE: "dev", PORT: String(port), HOOK_PORT: String(hookPort), DRAIN_SECONDS: "3" },
      stdio: "ignore"
    })
    const exited = new Promise<number | null>((resolve) => child!.once("exit", (code) => resolve(code)))
    const url = `http://127.0.0.1:${port}`
    for (let i = 0; i < 150 && (await status(`${url}/readyz`)) !== 200; i++) await pause(200)
    expect(await status(`${url}/readyz`)).toBe(200)
    expect(await status(`http://127.0.0.1:${hookPort}/readyz`)).toBe(200)
    // Longer than the 60 s of a gateway or a balancer, so that it is never the API that closes a connection between requests.
    for (const at of [port, hookPort]) {
      expect((await fetch(`http://127.0.0.1:${at}/livez`)).headers.get("keep-alive")).toBe("timeout=75")
    }

    const stopped = Date.now()
    child.kill("SIGTERM")
    await pause(500)
    // Draining: not ready, still alive, still listening.
    expect(await status(`${url}/readyz`)).toBe(503)
    expect(await status(`http://127.0.0.1:${hookPort}/readyz`)).toBe(503)
    expect(await status(`${url}/livez`)).toBe(200)
    // A request that is still being sent when the servers close is answered. Its connection could be used again, as a
    // gateway's could: nobody waits for that.
    const answered = new Promise<number | undefined>((resolve, reject) => {
      const login = request(`${url}/auth/dev-login`, {
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
        agent: new Agent({ keepAlive: true })
      }, (r) => {
        r.resume()
        resolve(r.statusCode)
      }).on("error", reject)
      login.write("{\"userId\":")
      setTimeout(() => login.end("\"nobody\"}"), 3_500 - (Date.now() - stopped))
    })
    expect(await answered).toBe(401)
    expect(await exited).toBe(0)
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(2_800) // it waited out the drain
    expect(Date.now() - stopped).toBeLessThan(10_000)
    expect(await status(`${url}/livez`)).toBeUndefined()
  }, 60_000)
})
