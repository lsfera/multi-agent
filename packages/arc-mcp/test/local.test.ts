import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { connectLocal } from "./local-client"

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
let client: Awaited<ReturnType<typeof connectLocal>>
beforeAll(async () => {
  client = await connectLocal({ command: at("../node_modules/.bin/tsx"), args: [at("./local-server.ts")] })
}, 30_000)
afterAll(() => client?.close())
const say = (args: Record<string, unknown>) => client.callTool({ name: "say", arguments: args })

describe("a server for the program that started it", () => {
  it("says what it is for and which tools change something", async () => {
    expect(client.getInstructions()).toBe("Say it once.")
    const { tools } = await client.listTools()
    expect(tools.map((t) => [t.name, t.annotations])).toEqual([
      ["say", { readOnlyHint: true, destructiveHint: false }],
      ["write", { readOnlyHint: false, destructiveHint: false }]
    ])
  })
  it("answers, and tells a failure as an answer the model reads", async () => {
    const good = await say({ word: "yes" })
    expect(good.content).toEqual([{ type: "text", text: "yes" }])
    expect(good.isError).toBeUndefined()
    expect(await say({ word: "fail" })).toMatchObject({ isError: true, content: [{ text: "fail" }] })
  })
  it("does not run a tool with arguments that do not fit, and outlives one that throws", async () => {
    for (const args of [{}, { word: 1 }, { word: "x", other: 1 }]) {
      const answer = await say(args).catch(() => ({ isError: true }))
      expect(answer.isError, JSON.stringify(args)).toBe(true)
    }
    expect((await say({ word: "throw" }).catch(() => ({ isError: true }))).isError).toBe(true)
    expect((await say({ word: "still here" })).content).toEqual([{ type: "text", text: "still here" }])
  })
})
