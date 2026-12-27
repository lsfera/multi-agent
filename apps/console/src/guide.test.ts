// The user guide (docs/user-guide.md) against the console it describes: a name changed on a screen changes there too.
import { RunOutcomeSchema } from "@agent-platform/contracts"
import { globSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { CHAPTERS, SIGNING_IN } from "./manual"
import { statusText } from "./words"

const guide = readFileSync(new URL("../../../docs/user-guide.md", import.meta.url), "utf8")
const source = globSync("**/*.ts", { cwd: import.meta.dirname, exclude: (f) => f.endsWith(".test.ts") })
  .map((f) => readFileSync(`${import.meta.dirname}/${f}`, "utf8")).join("\n")
/** What the console's source says between quotes. */
const said = [/"((?:[^"\\\n]|\\.)+)"/g, /`([^`\n]+)`/g].flatMap((quoted) =>
  [...source.matchAll(quoted)].map((m) => m[1]!.trim())
)

it("names in bold only what is on a screen", () => {
  const named = new Set([...guide.matchAll(/\*\*(.+?)\*\*/gs)].map((m) => m[1]!.replaceAll(/\s+/g, " ")))
  expect(named.size).toBeGreaterThan(40)
  const starts = (text: string, name: string) =>
    text === name || (text.startsWith(name) && /^[^\w]/.test(text.slice(name.length)))
  expect([...named].filter((name) => !said.some((text) => starts(text, name)))).toEqual([])
})

it("says of every way a run can end what happened", () => {
  const rows = [...guide.matchAll(/^\| ([a-z][a-z, ]+) \|/gm)].flatMap((m) => m[1]!.split(", "))
  for (const outcome of RunOutcomeSchema.literals) expect(rows).toContain(statusText(outcome))
})

const sections = [...guide.matchAll(/^## (.+)$/gm)].map((m) =>
  `#${m[1]!.toLowerCase().replaceAll(/[^\w -]/g, "").replaceAll(" ", "-")}`
)

it("has a chapter for every page of the console", () => {
  const roles = [["manager"], ["tenant_admin"], ["operator"], ["approver"], []] as const
  const chapters = Object.values(CHAPTERS).flatMap((of) =>
    roles.map((r) => of({ id: "x", displayName: "x", tenant: "acme" as never, roles: [...r] }))
  )
  // The empty one is the manual's own first page.
  for (const c of [SIGNING_IN, ...chapters]) if (c !== "") expect(sections).toContain(`#${c}`)
})

it("leads to sections and files that exist", () => {
  for (const [, target] of guide.matchAll(/\]\(([^)]+)\)/g)) {
    if (target!.startsWith("#")) expect(sections).toContain(target)
    else expect(() => readFileSync(new URL(target!, new URL("../../../docs/", import.meta.url)))).not.toThrow()
  }
})
