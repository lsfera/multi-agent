// What a draft of manifest.json takes from the server, and what it leaves as a person wrote it.
import { describe, expect, it } from "vitest"
import { draftManifest, type Offered } from "../src/tool-draft"
import type { ToolEntry } from "../src/tool-folder"

const entry = { id: "shop", version: "1.2.0" } as ToolEntry
const offered = (over: Partial<Offered> = {}): Offered => ({
  name: "find",
  description: "Finds items.\n\nArgs: none of the model's business.",
  inputSchemaDigest: `sha256:${"a".repeat(64)}`,
  inputSchema: {
    type: "object",
    $defs: { Kind: { type: "string", enum: ["new", "used"], description: "Of the class" } },
    properties: {
      text: { type: "string", description: "What to look for" },
      kind: { $ref: "#/$defs/Kind", description: "Only these" },
      limit: { anyOf: [{ type: "integer" }, { type: "null" }], default: null },
      tags: { type: "array", items: { type: "string" } }
    },
    required: ["text", "kind"]
  },
  outputSchema: {
    type: "object",
    $defs: {
      Item: {
        type: "object",
        properties: {
          id: { type: "string" },
          price: { type: "number" },
          seller: { anyOf: [{ type: "string" }, { type: "null" }] },
          sizes: { type: "array", items: { type: "string" } }
        },
        required: ["id", "price", "seller"]
      }
    },
    properties: { result: { type: "array", items: { $ref: "#/$defs/Item" } } },
    required: ["result"]
  },
  ...over
} as Offered)

describe("a first draft", () => {
  const { manifest, notes, open } = draftManifest(entry, [offered()], undefined)

  it("takes what the server says of its form, and decides nothing", () => {
    expect(manifest).toEqual({
      server: { id: "shop", name: "shop", version: "1.2.0" },
      tools: [{
        name: "shop.find",
        remoteName: "find",
        inputSchemaDigest: `sha256:${"a".repeat(64)}`,
        description: "Finds items.",
        sideEffect: "TODO",
        classification: "TODO",
        capability: "TODO",
        parameters: {
          text: { type: "string", description: "What to look for" },
          kind: { type: "string", enum: ["new", "used"], description: "Only these" },
          limit: { type: "number", required: false }
        },
        result: {
          kind: "rows",
          key: "rows",
          fields: {
            id: { type: "string" },
            price: { type: "number" },
            seller: { type: "string", required: false }
          }
        }
      }]
    })
    expect(open).toEqual(["shop.find"])
  })

  it("says what the platform cannot pass on", () => {
    expect(notes).toEqual([
      "shop.find: tags cannot be offered: a parameter is a text, a number or a yes or no",
      "shop.find: sizes of its answer cannot be passed on: a field is a text, a number or a yes or no"
    ])
  })

  it("gives an agent a text where the server does not say what it answers", () => {
    const plain = (outputSchema: unknown) =>
      draftManifest(entry, [offered({ outputSchema } as Partial<Offered>)], undefined)
    const unsaid = plain(undefined)
    expect(unsaid.manifest.tools[0]!["result"]).toEqual({ kind: "text" })
    expect(unsaid.notes.at(-1)).toContain("give the function a return type")
    const word = plain({ type: "object", properties: { result: { type: "string" } }, required: ["result"] })
    expect(word.manifest.tools[0]!["result"]).toEqual({ kind: "text" })
    expect(word.notes.at(-1)).not.toContain("return type")
  })
})

describe("a draft over a manifest", () => {
  const written = {
    server: { id: "shop", name: "shop", version: "1.0.0" },
    tools: [
      {
        name: "items.find",
        remoteName: "find",
        inputSchemaDigest: "old",
        description: "Looks for items on sale.",
        sideEffect: "read",
        classification: "internal",
        capability: "items.read",
        timeoutSeconds: 10,
        parameters: { text: { type: "string", description: "Words" } },
        result: { kind: "rows", key: "items", fields: { id: { type: "string" }, price: { type: "string" } } }
      },
      { name: "items.sell", remoteName: "sell", sideEffect: "write" }
    ]
  }
  const { manifest, notes, open } = draftManifest(entry, [offered()], written)
  const [tool] = manifest.tools

  it("keeps what a person decided and brings the rest up to date", () => {
    expect(manifest.server.version).toBe("1.2.0")
    expect(open).toEqual([])
    expect(tool).toMatchObject({
      name: "items.find",
      description: "Looks for items on sale.",
      sideEffect: "read",
      classification: "internal",
      capability: "items.read",
      timeoutSeconds: 10,
      inputSchemaDigest: `sha256:${"a".repeat(64)}`
    })
  })

  it("adds what the server now needs, and never what would only show an agent more", () => {
    expect(tool!["parameters"]).toEqual({
      text: { type: "string", description: "Words" },
      kind: { type: "string", enum: ["new", "used"], description: "Only these" }
    })
    expect(tool!["result"]).toEqual({
      kind: "rows",
      key: "items",
      fields: { id: { type: "string" }, price: { type: "number" } }
    })
    expect(notes).toEqual([
      "items.find: also takes limit, which you had left out: agents are not told of it",
      "items.find: tags cannot be offered: a parameter is a text, a number or a yes or no",
      "items.find: also answers with seller, which you had left out: agents do not see it",
      "items.find: sizes of its answer cannot be passed on: a field is a text, a number or a yes or no",
      "items.sell: taken out, as the server has no sell any more"
    ])
  })

  it("does not offer what the platform fills in", () => {
    const filled = draftManifest(entry, [offered()], {
      tools: [{ ...written.tools[0], fixed: { limit: 5 }, idempotency: { argument: "kind" } }]
    })
    expect(Object.keys(filled.manifest.tools[0]!["parameters"] as object)).toEqual(["text"])
    expect(filled.notes.join()).not.toMatch(/limit|kind/)
  })
})
