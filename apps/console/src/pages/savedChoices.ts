// What was decided when an integration was saved, as the form asks for it again. Its document is not kept: without it the
// operations are known as they were offered, and with it each value of a body has the choice it had. Pure, so it is
// tested without a browser.
import type { ApiIntegration, ApiOperation } from "@agent-platform/contracts"
import { type BodyField, defaultChoices, type FieldChoice } from "./bodyChoices"

type Tool = ApiIntegration["tools"][number]

/** The operations offered now, as far as they are known without the document. None has its body's `fields`. */
export const savedOperations = (tools: readonly Tool[]): ApiOperation[] =>
  tools.map((t) => ({
    id: t.operationId,
    method: t.method ?? "GET",
    path: t.path,
    summary: "",
    parameters: t.parameters,
    ...(t.encoding ? { encoding: t.encoding } : {})
  }))

/** What was chosen for each value of a body, of those the document has now. One it needs and did not is as in a new one. */
export const savedChoices = (tool: Tool, fields: readonly BodyField[]): Record<string, FieldChoice> => {
  const fresh = defaultChoices(fields)
  return Object.fromEntries(fields.map((f): [string, FieldChoice] => {
    const usual = fresh[f.field]!
    const offered = tool.parameters.find((p) => p.in === "body" && (p.field ?? p.name) === f.field)
    if (offered) {
      return [f.field, {
        use: "offered",
        name: offered.name,
        required: offered.required,
        value: "",
        ...(offered.scale ? { scale: offered.scale } : {}),
        // Said by whoever saved it through the API, or in a pack: the form keeps it, as nobody typed another here.
        ...(offered.description && offered.description !== f.description ? { description: offered.description } : {})
      }]
    }
    const fixed = tool.fixed?.find((x) => x.in === "body" && x.field === f.field)
    if (fixed) return [f.field, { ...usual, use: "fixed", value: String(fixed.value) }]
    return [f.field, f.required ? usual : { ...usual, use: "left" }]
  }))
}

/** Values of the address that were fixed for every call, which the form does not ask for: they stay while the API takes them. */
export const fixedInAddress = (tool: Tool | undefined, operation: Pick<ApiOperation, "parameters">) =>
  (tool?.fixed ?? []).filter((x) =>
    x.in === "query" && operation.parameters.some((p) => p.in === "query" && p.name === x.field)
  ).map(({ field, value }) => ({ field, value }))

/** Operations offered now that the document no longer has, or no longer in a form that can be offered. */
export const goneFrom = (tools: readonly Tool[], operations: readonly ApiOperation[]) => {
  const there = new Set(operations.filter((o) => !o.unsupported).map((o) => o.id))
  return tools.map((t) => t.operationId).filter((id) => !there.has(id))
}
