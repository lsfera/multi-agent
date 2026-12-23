import { Effect, Result, Schema } from "effect"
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

  /**
   * Adds an agent. A bad declaration is a typed failure, so it never starts and nothing throws.
   * Checks are in `whyRefused`, a plain function, so `register` holds the same ones.
   */
  add(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): Effect.Effect<this, RegistryError> {
    // Checked when the effect runs, not when it is built: two of them for one id cannot both pass.
    return Effect.suspend(() => {
      const reason = this.whyRefused(declaration, impls)
      return reason === undefined
        ? Effect.succeed(this.keep(declaration, impls))
        : Effect.fail(new RegistryError({ reason }))
    })
  }

  /** The same as `add`, for a declaration written in code (tests, examples): it throws RegistryError, so a bad one never starts. */
  register(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): this {
    const reason = this.whyRefused(declaration, impls)
    if (reason !== undefined) throw new RegistryError({ reason })
    return this.keep(declaration, impls)
  }

  private keep(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): this {
    this.agents.set(declaration.id, { declaration, impls })
    return this
  }

  /** Why a declaration cannot be added, or `undefined` when it can. */
  private whyRefused(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): string | undefined {
    const decoded = Schema.decodeUnknownResult(AgentDeclarationSchema)(declaration)
    if (Result.isFailure(decoded)) return `invalid declaration: ${decoded.failure.message}`
    if (this.agents.has(declaration.id)) return `agent ${declaration.id} already registered`
    const names = new Set<string>()
    for (const t of declaration.tools) {
      if (names.has(t.name)) return `duplicate tool ${t.name}`
      names.add(t.name)
      if (!impls[t.name]) return `tool ${t.name} has no implementation`
      if (t.sideEffect === "write" && !t.idempotent && !t.atMostOnce) {
        return `write tool ${t.name} must be idempotent (honor the idempotency key) or be called at most once, and say so`
      }
      for (const f of [...(t.summaryFields ?? []), ...(t.amountField ? [t.amountField] : [])]) {
        if (!Object.hasOwn(t.parameters, f)) return `tool ${t.name}: ${f} is used but not declared in parameters`
      }
      if (t.amountField && t.parameters[t.amountField]?.type !== "number") {
        return `tool ${t.name}: amountField ${t.amountField} must be a number parameter`
      }
      if (t.amountField && !(t.summaryFields ?? []).includes(t.amountField)) {
        return `tool ${t.name}: amountField must also be in summaryFields so approvers see it`
      }
    }
    for (const name of Object.keys(impls)) {
      if (!names.has(name)) return `implementation ${name} has no descriptor`
    }
    if (declaration.limits.maxSteps < 1) return "maxSteps must be at least 1"
    return undefined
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
