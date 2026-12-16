import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { RegistryError } from "./errors"
import { AgentDeclarationSchema } from "./schemas"
import type { AgentDeclaration, ToolDescriptor, ToolImpl } from "./types"

// Key order must not change the hash, at any depth (parameters is a nested object).
const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ?
    v.map(sortKeys)
    : v !== null && typeof v === "object"
    ? Object.fromEntries(
      Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sortKeys(x)])
    )
    : v

/** Hash of a JSON value that does not depend on key order. */
export function canonicalHash(v: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(sortKeys(v))).digest("hex")}`
}

/** Canonical hash of a tool descriptor: pins what policy decided about. Changing a descriptor changes the hash. */
export const descriptorHash = (d: ToolDescriptor): string => canonicalHash(d)

export function agentCapabilities(a: AgentDeclaration): readonly string[] {
  return a.capabilities ?? [...new Set(a.tools.map((t) => t.capability))]
}

interface Entry {
  declaration: AgentDeclaration
  impls: Record<string, ToolImpl>
}

export class AgentRegistry {
  private agents = new Map<string, Entry>()

  /** Registration runs at startup, at the edge: it throws RegistryError so a bad declaration never starts. */
  register(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): this {
    try {
      Schema.decodeUnknownSync(AgentDeclarationSchema)(declaration)
    } catch (e) {
      throw new RegistryError({ reason: `invalid declaration: ${(e as Error).message}` })
    }
    if (this.agents.has(declaration.id)) {
      throw new RegistryError({ reason: `agent ${declaration.id} already registered` })
    }
    const names = new Set<string>()
    for (const t of declaration.tools) {
      if (names.has(t.name)) throw new RegistryError({ reason: `duplicate tool ${t.name}` })
      names.add(t.name)
      if (!impls[t.name]) throw new RegistryError({ reason: `tool ${t.name} has no implementation` })
      if (t.sideEffect === "write" && !t.idempotent && !t.atMostOnce) {
        throw new RegistryError({
          reason:
            `write tool ${t.name} must be idempotent (honor the idempotency key) or be called at most once, and say so`
        })
      }
      for (const f of [...(t.summaryFields ?? []), ...(t.amountField ? [t.amountField] : [])]) {
        if (!(f in t.parameters)) {
          throw new RegistryError({ reason: `tool ${t.name}: ${f} is used but not declared in parameters` })
        }
      }
      if (t.amountField && t.parameters[t.amountField]?.type !== "number") {
        throw new RegistryError({ reason: `tool ${t.name}: amountField ${t.amountField} must be a number parameter` })
      }
      if (t.amountField && !(t.summaryFields ?? []).includes(t.amountField)) {
        throw new RegistryError({
          reason: `tool ${t.name}: amountField must also be in summaryFields so approvers see it`
        })
      }
    }
    for (const name of Object.keys(impls)) {
      if (!names.has(name)) throw new RegistryError({ reason: `implementation ${name} has no descriptor` })
    }
    if (declaration.limits.maxSteps < 1) throw new RegistryError({ reason: "maxSteps must be at least 1" })
    this.agents.set(declaration.id, { declaration, impls })
    return this
  }

  /** An unknown agent is a typed failure, not a throw. */
  agent(id: string): Effect.Effect<AgentDeclaration, RegistryError> {
    const e = this.agents.get(id)
    return e ? Effect.succeed(e.declaration) : Effect.fail(new RegistryError({ reason: `unknown agent ${id}` }))
  }

  tool(
    agentId: string,
    tool: string
  ): Effect.Effect<{ descriptor: ToolDescriptor; impl: ToolImpl; hash: string }, RegistryError> {
    const e = this.agents.get(agentId)
    const descriptor = e?.declaration.tools.find((t) => t.name === tool)
    const impl = e?.impls[tool]
    return e && descriptor && impl
      ? Effect.succeed({ descriptor, impl, hash: descriptorHash(descriptor) })
      : Effect.fail(new RegistryError({ reason: `agent ${agentId} has no tool ${tool}` }))
  }

  list(): AgentDeclaration[] {
    return [...this.agents.values()].map((e) => e.declaration)
  }
}
