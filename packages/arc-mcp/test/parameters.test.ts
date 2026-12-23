import { describe, expect, it } from "vitest"
import { parameterProblem } from "../src/catalog"

const tool = (parameters: Record<string, { type: "string" | "number" | "boolean" }>) => ({ parameters }) as never

describe("the parameters a manifest declares against the server's schema", () => {
  it("accepts a type the server lists among alternatives (a name, or a list of names)", () => {
    const schema = {
      properties: { repoName: { anyOf: [{ type: "string" }, { type: "array" }] } },
      required: ["repoName"]
    }
    expect(parameterProblem(tool({ repoName: { type: "string" } }), schema)).toBeUndefined()
  })

  it("refuses a type the server does not list, in a choice as in a plain property", () => {
    const choice = { properties: { repoName: { anyOf: [{ type: "array" }, { type: "boolean" }] } } }
    expect(parameterProblem(tool({ repoName: { type: "string" } }), choice)).toMatch(/another type/)
    expect(parameterProblem(tool({ n: { type: "string" } }), { properties: { n: { type: "number" } } })).toMatch(
      /another type/
    )
  })

  it("misses what the server requires, whatever its name", () => {
    const needs = (name: string) => ({ properties: { [name]: { type: "string" } }, required: [name] })
    for (const name of ["repoName", "toString"]) {
      expect(parameterProblem(tool({}), needs(name))).toBe(`the server requires ${name}`)
    }
  })

  it("refuses a parameter the server does not take, and one with no type to compare", () => {
    expect(parameterProblem(tool({ x: { type: "string" } }), { properties: {} })).toMatch(/not one the server takes/)
    expect(parameterProblem(tool({ x: { type: "string" } }), { properties: { x: {} } })).toMatch(
      /not one the server takes/
    )
  })
})
