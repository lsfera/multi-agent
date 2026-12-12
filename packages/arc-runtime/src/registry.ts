import { createHash } from "node:crypto";
import { Schema } from "effect";
import { RegistryError } from "./errors.ts";
import { AgentDeclarationSchema } from "./schemas.ts";
import type { AgentDeclaration, ToolDescriptor, ToolImpl } from "./types.ts";


/** Canonical hash of a tool descriptor: pins what policy decided about. Changing a descriptor changes the hash. */
export function descriptorHash(d: ToolDescriptor): string {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(d).sort(([a], [b]) => a.localeCompare(b))));
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function agentCapabilities(a: AgentDeclaration): string[] {
  return a.capabilities ?? [...new Set(a.tools.map((t) => t.capability))];
}

interface Entry { declaration: AgentDeclaration; impls: Record<string, ToolImpl> }

export class AgentRegistry {
  private agents = new Map<string, Entry>();

  /** Registration runs at startup, at the edge: it throws RegistryError so a bad declaration never starts. */
  register(declaration: AgentDeclaration, impls: Record<string, ToolImpl>): this {
    try { Schema.decodeUnknownSync(AgentDeclarationSchema)(declaration); }
    catch (e) { throw new RegistryError({ reason: `invalid declaration: ${(e as Error).message}` }); }
    if (this.agents.has(declaration.id)) throw new RegistryError({ reason: `agent ${declaration.id} already registered` });
    const names = new Set<string>();
    for (const t of declaration.tools) {
      if (names.has(t.name)) throw new RegistryError({ reason: `duplicate tool ${t.name}` });
      names.add(t.name);
      if (!impls[t.name]) throw new RegistryError({ reason: `tool ${t.name} has no implementation` });
      if (t.sideEffect === "write" && !t.idempotent) {
        throw new RegistryError({ reason: `write tool ${t.name} must be idempotent (honor the idempotency key) and say so` });
      }
      if (t.amountField && !(t.summaryFields ?? []).includes(t.amountField)) {
        throw new RegistryError({ reason: `tool ${t.name}: amountField must also be in summaryFields so approvers see it` });
      }
    }
    for (const name of Object.keys(impls)) {
      if (!names.has(name)) throw new RegistryError({ reason: `implementation ${name} has no descriptor` });
    }
    if (declaration.limits.maxSteps < 1) throw new RegistryError({ reason: "maxSteps must be at least 1" });
    this.agents.set(declaration.id, { declaration, impls });
    return this;
  }

  agent(id: string): AgentDeclaration {
    const e = this.agents.get(id);
    if (!e) throw new RegistryError({ reason: `unknown agent ${id}` });
    return e.declaration;
  }

  tool(agentId: string, tool: string): { descriptor: ToolDescriptor; impl: ToolImpl; hash: string } {
    const e = this.agents.get(agentId);
    const descriptor = e?.declaration.tools.find((t) => t.name === tool);
    const impl = e?.impls[tool];
    if (!e || !descriptor || !impl) throw new RegistryError({ reason: `agent ${agentId} has no tool ${tool}` });
    return { descriptor, impl, hash: descriptorHash(descriptor) };
  }

  list(): AgentDeclaration[] { return [...this.agents.values()].map((e) => e.declaration); }
}
