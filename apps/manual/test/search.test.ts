import { Result } from "effect"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { find, stem } from "../site/search.js"
import { GUIDE, GUIDES } from "../src/contents"
import { entriesOf, manualOf } from "../src/pages"

const docs = new URL("../../../docs/", import.meta.url)
const entries = entriesOf(Result.getOrThrow(manualOf(
  Object.fromEntries([GUIDE, ...GUIDES].map((f) => [f, readFileSync(new URL(f, docs), "utf8")]))
)))
const pages = (question: string) => find(entries, question).map((f) => f.entry.page)
const first = (question: string) => pages(question)[0]

describe("the search", () => {
  it("answers what people ask with the page that is about it", () => {
    expect(first("how do I approve something?")).toBe("Approving")
    expect(first("rejected")).toBe("Approving")
    expect(first("start a chat")).toBe("Running a job, or chatting")
    expect(first("change the limit")).toBe("Limits")
    expect(first("which key is used")).toBe("Keys")
    expect(first("admit a job")).toBe("Admitting a job")
    expect(first("install a pack")).toBe("Your first agent, from a ready-made pack")
    expect(first("something does not work")).toBe("When something does not work")
    expect(pages("a button is missing").slice(0, 2)).toContain("When something does not work")
    expect(first("tokens")).toBe("Seeing how it goes: the dashboard")
  })

  it("leads to the heading when a long page has one", () => {
    const [found] = find(entries, "tool in this repository")
    expect(found!.entry).toMatchObject({ href: "./write-a-tool-of-your-own#a-tool-in-this-repository" })
  })

  it("finds a word in its other forms, whatever its case and accents", () => {
    for (const word of ["approve", "approves", "approved", "approving", "approval"]) expect(stem(word)).toBe("approv")
    for (const word of ["admit", "admits", "admitted", "admitting"]) expect(stem(word)).toBe("admit")
    for (const word of ["run", "runs", "running"]) expect(stem(word)).toBe("run")
    expect(first("ÀPPROVE")).toBe("Approving")
  })

  it("finds nothing where there is nothing, and does not fail on odd input", () => {
    for (const question of ["", "   ", "?!", "zebra", "<script>zebra</script>"]) {
      expect(find(entries, question)).toEqual([])
    }
    expect(find(entries, "how do I").length).toBeGreaterThan(0) // only common words: better than nothing
    expect(find(entries, "zebra approval")[0]!.entry.page).toBe("Approving") // what is there of it
  })

  it("shows the words around what was found, and marks it", () => {
    const [found] = find([{
      href: "./x",
      page: "X",
      text: `${"before ".repeat(40)}the limit holds ${"after ".repeat(80)}`
    }], "limits")
    const text = found!.snippet.map((p) => p.text).join("")
    expect(found!.snippet.filter((p) => p.hit).map((p) => p.text)).toEqual(["limit"])
    expect(text).toMatch(/^… before .*the limit holds after .* …$/)
    expect(text.length).toBeLessThan(200)
  })
})
