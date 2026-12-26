import { fileSecrets, temporalCredential } from "@agent-platform/arc-config"
import { openTemporal, type TemporalAccess } from "@agent-platform/arc-runtime"
import type { TenantId } from "@agent-platform/contracts"
import { type GuardedTemporal, startGuardedTemporal } from "@agent-platform/testing"
import { Connection } from "@temporalio/client"
import { Effect, Exit, Scope } from "effect"
import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { type AddressInfo, connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createTlsServer } from "node:tls"
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest"
import { requireGuarded, temporalControllerScoped } from "../src"
import type { Unavailable } from "../src/domain/errors"
import { runId, tenantId } from "../src/domain/ids"
import { createDatabase } from "../src/testing"
import { makeNamespace } from "./support/temporal"

// The control API's credential for Temporal, on a server that checks it, over TLS: kept current, reported when it opens
// nothing, and required in production, as is a server that turns strangers away. What a worker's opens is tested with
// real workers (apps/worker/test/temporal-access.integration.test.ts).

const [acme, globex] = ["acme", "globex"].map(tenantId) as [TenantId, TenantId]
const NAMESPACE = "desk-{tenant}"
const both = ["desk-acme:write", "desk-globex:write"]

let server: GuardedTemporal
let dir = ""
const scopes: Scope.Closeable[] = []

beforeAll(async () => {
  ;[server, dir] = await Promise.all([startGuardedTemporal(), mkdtemp(join(tmpdir(), "temporal-access-"))])
  const root = await Connection.connect({
    address: server.address,
    tls: { serverRootCACertificate: Buffer.from(server.ca) },
    apiKey: server.token(["temporal-system:admin"])
  })
  await Promise.all([makeNamespace(root, "desk-acme"), makeNamespace(root, "desk-globex")])
  await root.close()
}, 60_000)
afterAll(async () => {
  await Promise.all(scopes.map((s) => Effect.runPromise(Scope.close(s, Exit.void))))
  await Promise.all([server?.stop(), dir ? rm(dir, { recursive: true, force: true }) : undefined])
})

/** A folder of secrets with this credential in it, as a deployment mounts one, and a way to replace it. */
const mounted = async (credential: string) => {
  const folder = await mkdtemp(join(dir, "s-"))
  const replace = (value: string) => writeFile(join(folder, "temporal"), `${value}\n`)
  await replace(credential)
  const access: TemporalAccess = {
    address: server.address,
    tls: undefined,
    authority: Buffer.from(server.ca),
    credential: temporalCredential(fileSecrets(folder)),
    check: "200 millis"
  }
  return { folder, replace, access }
}
const controllerOf = async (access: TemporalAccess, tenants: readonly TenantId[] = [acme, globex]) => {
  const scope = Scope.makeUnsafe()
  scopes.push(scope)
  return Effect.runPromise(
    temporalControllerScoped(access, tenants, "agent-runs", undefined, NAMESPACE).pipe(
      Effect.provideService(Scope.Scope, scope)
    )
  )
}
const answers = (e: Effect.Effect<unknown, unknown>) =>
  Effect.runPromise(e.pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false))))

describe("the control API's credential", () => {
  it("opens each tenant's namespace, and is taken up when its file is replaced", async () => {
    const m = await mounted(server.token(both))
    const controller = await controllerOf(m.access)
    const begin = (id: string, tenant: TenantId) =>
      controller.start(runId(id), { agentId: "a", tenant, requester: "bob", input: {} })
    expect(await Effect.runPromise(begin("run-1", acme))).toEqual({ started: true })
    expect(await Effect.runPromise(begin("run-1", globex))).toEqual({ started: true })
    expect(await answers(controller.ping())).toBe(true)

    await m.replace(server.token(both, -60)) // one that has run out
    await vi.waitFor(async () => expect(await answers(controller.ping())).toBe(false), { timeout: 10_000 })
    expect(await answers(begin("run-2", acme))).toBe(false)
    await m.replace(server.token(both))
    await vi.waitFor(async () => expect(await answers(controller.ping())).toBe(true), { timeout: 10_000 })
    expect(await Effect.runPromise(begin("run-2", acme))).toEqual({ started: true })
  })

  it("lets the API ask what waits for a tenant's worker", async () => {
    const m = await mounted(server.token(both))
    const controller = await controllerOf(m.access)
    const waits = (tenant: TenantId) => Effect.runPromise(controller.hasWaitingWork(tenant))
    await Effect.runPromise(
      controller.start(runId("run-waits"), { agentId: "a", tenant: globex, requester: "bob", input: {} })
    )
    await vi.waitFor(async () => expect(await waits(globex)).toBe(true), { timeout: 15_000, interval: 250 })
    // Not known is not the same as nothing: who asks leaves the worker as it is.
    const other = await controllerOf((await mounted(server.token(["desk-acme:write"]))).access)
    expect(await answers(other.hasWaitingWork(globex))).toBe(false)
  })

  it("is ready while one tenant's namespace answers, though another's does not", async () => {
    const m = await mounted(server.token(["desk-acme:write"]))
    expect(await answers((await controllerOf(m.access)).ping())).toBe(true)
    expect(await answers((await controllerOf(m.access, [globex])).ping())).toBe(false)
  })

  it("does not take the server's own version for an answer", async () => {
    // Told to a caller with a valid token for another namespace, and to one with none: only what it opens counts.
    const m = await mounted(server.token(["desk-other:write"]))
    expect(await answers((await controllerOf(m.access)).ping())).toBe(false)
  })
})

describe("a server that must turn strangers away", () => {
  const refusal = (access: TemporalAccess) =>
    Effect.runPromise(Effect.flip(requireGuarded(access, "desk-acme"))).then((e: Unavailable) => String(e.cause))

  it("is one that refuses a call without a credential, whatever ours is", async () => {
    const m = await mounted("not even a token")
    await Effect.runPromise(requireGuarded(m.access, "desk-acme"))
    await Effect.runPromise(requireGuarded(m.access, "desk-nobody-made"))
  })

  it("is not a development server, with the namespace or without it", async () => {
    const open = openTemporal(inject("temporalAddress"))
    expect(await refusal(open)).toContain("answers a caller with no credential")
    await expect(Effect.runPromise(requireGuarded(open, "default"))).rejects.toThrow()
  })

  it("is not one that cannot be reached, which has refused nothing", async () => {
    expect(await refusal(openTemporal("localhost:1"))).not.toContain("answers a caller")
  }, 20_000)
})

describe("the API process in production", () => {
  let issuer: Server
  let issuerUrl = ""
  beforeAll(async () => {
    // Only its discovery document is asked for at start; signing in is tested against Dex.
    issuer = createServer((_, response) => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({
        issuer: issuerUrl,
        jwks_uri: `${issuerUrl}/keys`,
        authorization_endpoint: `${issuerUrl}/auth`,
        token_endpoint: `${issuerUrl}/token`
      }))
    })
    await new Promise<void>((resolve) => issuer.listen(0, "127.0.0.1", resolve))
    issuerUrl = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`
  })
  afterAll(() => void issuer.close())

  /** The real server with a deployment's settings, until it says it serves or it ends. */
  const start = async (over: Record<string, string>) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: {
        PATH: process.env.PATH,
        PORT: "0",
        HOOK_PORT: "0",
        OIDC_ISSUER: issuerUrl,
        OIDC_CLIENT_ID: "console",
        INGEST_TOKENS: "acme=a-token,globex=g-token",
        INSTALLER_TOKEN: "i-token",
        DATABASE_URL: await createDatabase(inject("postgresUrl")),
        TEMPORAL_NAMESPACE: NAMESPACE,
        ...over
      }
    })
    return new Promise<{ said: string; ended: number | null | undefined }>((resolve) => {
      let said = ""
      const heard = (chunk: Buffer) => {
        said += chunk.toString()
        if (!said.includes("control api on")) return
        resolve({ said, ended: undefined })
        child.kill("SIGKILL")
      }
      child.stdout.on("data", heard)
      child.stderr.on("data", heard)
      child.once("close", (code) => resolve({ said, ended: code }))
    })
  }

  it("starts with a credential on a server that checks it, and on no other", async () => {
    const authority = join(dir, "ca.pem")
    await writeFile(authority, server.ca)
    const guarded = {
      TEMPORAL_ADDRESS: server.address,
      TEMPORAL_TLS_CA: authority,
      SECRET_TEMPORAL: server.token(both)
    }
    // The development server, which takes anyone's call, with TLS in front of it: every setting is right, and it is open.
    const [host, port] = inject("temporalAddress").split(":") as [string, string]
    const front = createTlsServer({ ...server.certificate, ALPNProtocols: ["h2"] }, (from) => {
      const to = connect(Number(port), host)
      for (const socket of [from, to]) socket.on("error", () => [from, to].forEach((s) => s.destroy()))
      from.pipe(to).pipe(from)
    })
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve))
    const openAddress = `localhost:${(front.address() as AddressInfo).port}`

    const [serves, open, plain, shared, bare] = await Promise.all([
      start(guarded),
      start({ ...guarded, TEMPORAL_ADDRESS: openAddress }),
      start({ TEMPORAL_ADDRESS: inject("temporalAddress"), SECRET_TEMPORAL: "x", TEMPORAL_TLS: "off" }),
      start({ ...guarded, TEMPORAL_NAMESPACE: "default" }),
      start({ TEMPORAL_ADDRESS: server.address, TEMPORAL_TLS_CA: authority })
    ])
    front.close()
    expect(serves.said).toContain("control api on")
    expect([serves, open, plain, shared, bare].map((p) => p.ended)).toEqual([undefined, 1, 1, 1, 1])
    expect(open.said).toContain("answers a caller with no credential")
    expect(plain.said).toContain("TEMPORAL_TLS is off")
    expect(shared.said).toContain("TEMPORAL_NAMESPACE with {tenant}")
    expect(bare.said).toContain("the secret \"temporal\"")
    expect(bare.said).not.toContain("TEMPORAL_TLS is off") // it is not: it only has nothing to go with yet
    for (const { said } of [serves, open, shared]) expect(said).not.toContain(guarded.SECRET_TEMPORAL)
  }, 60_000)
})
