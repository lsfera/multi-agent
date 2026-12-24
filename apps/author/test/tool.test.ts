// The kit for a tool of one's own, against real images on this machine's Docker: what passes, and what each mistake is
// told. One check builds, starts and tries a tool, so the cases run side by side.
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import { checkTool, newTool, writeDraft } from "../src/tool"
import { readTool } from "../src/tool-folder"
import { change, guideExample, ok, refusal, temporary, write } from "./support"

const quiet = { say: () => Effect.void }
const ids = ["word-count", "invoice-mail"]
/** The images the checks built: kept for an author, who checks again, and not for a test. */
afterAll(async () => {
  const mine = new Set(ids.map((id) => `agent-platform-tool-${id}:check`))
  const all = (await docker("images", "--format", "{{.Repository}}:{{.Tag}}")).split("\n")
  await docker("rmi", ...all.filter((i) => mine.has(i)))
})

/** A tool from the starter, under a name of its own, with these files changed. */
const tool = async (name: string, changed: Readonly<Record<string, string>> = {}) => {
  const id = `${name}-${randomBytes(3).toString("hex")}`
  ids.push(id)
  const folder = join(await temporary(), id)
  await ok(newTool(folder))
  await write(folder, changed)
  return { folder, id }
}
const text = (folder: string, file: string) => readFile(join(folder, file), "utf8")
const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim()

/** What a person decides of every tool the draft left open. */
const decide = (folder: string, over: Record<string, unknown> = {}) =>
  change(join(folder, "manifest.json"), (m) => ({
    ...m,
    tools: m.tools.map((t: Record<string, unknown>) => ({
      ...t,
      sideEffect: "read",
      classification: "public",
      capability: "test.use",
      description: "For a test.",
      ...over
    }))
  }))

describe("starting a tool", () => {
  it("writes the starter under the folder's name, and never over anything", async () => {
    const { folder, id } = await tool("vat")
    expect((await readdir(folder)).sort()).toEqual([
      "Dockerfile",
      "entry.json",
      "examples.json",
      "manifest.json",
      "requirements.in",
      "requirements.txt",
      "server.py",
      "tool.py"
    ])
    for (const f of await readdir(folder)) expect(await text(folder, f)).not.toMatch(/vat-split|VAT split/)
    expect((await ok(readTool(folder))).entry.id).toBe(id)
    expect(await refusal(newTool(folder))).toContain("is not empty")
    expect(await refusal(newTool(join(folder, "My Tool")))).toContain("cannot be a tool's id")
  })
})

describe("the files of a tool", () => {
  it("are all read, and every problem is said at once, before anything is built", async () => {
    const { folder } = await tool("files")
    await change(join(folder, "entry.json"), (e) => ({ ...e, version: "2.0.0", network: "platform" }))
    await change(join(folder, "examples.json"), (x) => [
      { ...x[0], arguments: { gross: "122", country: "IT" } },
      { ...x[0], tool: "other.tool" }
    ])
    const said = await refusal(checkTool(folder, quiet))
    expect(said).toContain("is not ready. 4 problems:")
    expect(said).toContain("manifest.json: it is for version 1.0.0, and entry.json says 2.0.0")
    expect(said).toContain("does not get the platform's own network")
    expect(said).toMatch(/example 1, of files-\w+\.split_vat: gross must be a number/)
    expect(said).toContain("example 2 calls other.tool, which manifest.json does not have")

    const none = await tool("files")
    await write(none.folder, { "examples.json": "[]" })
    expect(await refusal(readTool(none.folder))).toMatch(/no example of files-\w+\.split_vat/)
    await change(join(none.folder, "entry.json"), (e) => ({ ...e, auth: undefined, port: "8000", image: "x" }))
    expect(await refusal(readTool(none.folder))).toMatch(/entry\.json: [\s\S]*image[\s\S]*/)
    expect(await refusal(checkTool(await temporary(), quiet))).toContain("name the folder of a tool, or start one")
  })
})

const TWO_FUNCTIONS = `
def double(x: float) -> dict:
    """Doubles."""
    return {"x": 2 * x}
`

describe.concurrent("trying a tool", { timeout: 110_000 }, () => {
  it("passes the starter as it is, and says what it does and how it runs", async () => {
    const { folder, id } = await tool("vat")
    const said = await ok(checkTool(folder, quiet))
    expect(said).toContain(`${id} 1.0.0 passes: the platform can run it and call it.`)
    expect(said).toContain(`reads    ${id}.split_vat(gross, country) (public, for agents with vat.calculate)`)
    expect(said).toContain("reaches  nothing outside: no internet and no database")
    expect(said).toContain("2 examples right")
    expect(said).toContain("entry.json still says TODO for publisher")
  })

  it("passes one in another language that shares nothing with it", async () => {
    const folder = join(await temporary(), "word-count")
    await cp(new URL("./node-tool", import.meta.url).pathname, folder, { recursive: true })
    const starter = await tool("vat")
    await write(folder, {
      "entry.json": (await text(starter.folder, "entry.json")).replaceAll(starter.id, "word-count")
    })
    expect(await ok(writeDraft(folder, quiet))).toContain("Yours to decide, where it says TODO: word-count.count")
    await write(folder, {
      "examples.json": JSON.stringify([
        { tool: "word-count.count", arguments: { text: "one two  three" }, answer: { text: "3 words" } }
      ])
    })
    const said = await refusal(checkTool(folder, quiet))
    expect(said).toContain("word-count.count: sideEffect is yours to decide")
    expect(said).toContain("word-count.count: capability is yours to decide")
    await decide(folder)
    expect(await ok(checkTool(folder, quiet))).toContain("word-count 1.0.0 passes")

    // One that asks who is there only at the first message.
    const asks = "if (!await isGood(req.headers.authorization ?? \"\")) return res.writeHead(401).end()"
    const body = "const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())"
    const server = await text(folder, "server.mjs")
    await write(folder, {
      "server.mjs": server.replace(asks, "").replace(body, `${body}\n  if (method === "initialize") { ${asks} }`)
    })
    expect(await refusal(checkTool(folder, quiet))).toContain("it lets a caller in with no token")
  })

  it("says what is wrong with every call at once, in words its author can act on", async () => {
    const { folder, id } = await tool("wrong", {
      "tool.py": `
import time

def slow(x: float) -> dict:
    time.sleep(6)
    return {}

def large(x: float) -> str:
    return "a" * 40000

def keeps(x: float) -> str:
    open("/app/kept", "w").write("x")
    return "kept"

def breaks(x: float) -> str:
    raise RuntimeError("the tax office is closed")

def eats(x: float) -> str:
    return str(len(bytearray(600 * 1024 * 1024)))

def other(x: float) -> str:
    return "other"

TOOLS = [slow, large, keeps, breaks, other, eats]
`
    })
    await ok(writeDraft(folder, quiet))
    await decide(folder)
    // The one that stops the server comes first: the others are still tried, on the one that came back.
    const names = ["eats", "slow", "large", "keeps", "breaks", "other"]
    await write(folder, {
      "examples.json": JSON.stringify(
        names.map((n) => ({ tool: `${id}.${n}`, arguments: { x: 1 }, answer: { text: "kept" } }))
      )
    })
    const said = await refusal(checkTool(folder, quiet))
    expect(said).toContain("is not ready. 6 problems:")
    expect(said).toMatch(/\.slow with \{"x":1\} took longer than the 4 s a call has\. A read may have up to 30/)
    expect(said).toMatch(/\.large with .* The reason: the answer is 40 KB, and at most 32 KB is taken/)
    // The error is the server's own to show: what it answers says only that the call failed.
    const told = (name: string) => said.slice(said.indexOf(`${id}.${name} with`)).split("\n- ")[0]
    expect(told("keeps")).toMatch(/An agent learns no more than that\.[\s\S]*Read-only file system: '\/app\/kept'/)
    expect(told("breaks")).toMatch(/An agent learns no more than that\.[\s\S]*RuntimeError: the tax office is closed/)
    expect(said).toMatch(/\.other with .* answered something else/)
    expect(said).toContain("expected {\"text\":\"kept\"}")
    expect(said).toContain("got      {\"text\":\"other\"}")
    expect(said).toMatch(/\.eats with .*: the server stopped during the call, .* more than its 256 MB of memory/)
  })

  it("makes a write only when it is told to", async () => {
    const { folder, id } = await tool("write", {
      "tool.py": `
made = []

def pay(amount: float) -> str:
    made.append(amount)
    return f"paid {len(made)}"

TOOLS = [pay]
`
    })
    await ok(writeDraft(folder, quiet))
    await decide(folder, { sideEffect: "write" })
    const example = { tool: `${id}.pay`, arguments: { amount: 5 } }
    await write(folder, { "examples.json": JSON.stringify([{ ...example, answer: { text: "paid 1" } }]) })
    expect(await refusal(checkTool(folder, quiet))).toContain("a write must say how a repeat is handled")
    await decide(folder, { sideEffect: "write", idempotency: "ledger" })
    const unmade = await ok(checkTool(folder, quiet))
    expect(unmade).toContain("0 examples right")
    expect(unmade).toContain("its examples were not run: --writes runs them, for real")
    expect(unmade).toContain("takes amount: if that is money, name it in \"amountField\"")
    await write(folder, {
      "examples.json": JSON.stringify([
        { ...example, answer: { text: "paid 1" } },
        { ...example, answer: { text: "paid 2" } }
      ])
    })
    expect(await ok(checkTool(folder, { ...quiet, writes: true }))).toContain("2 examples right")
  })

  it("does not pass a server that lets a stranger in", async () => {
    const { folder } = await tool("doors")
    const server = await text(folder, "server.py")
    await write(folder, { "server.py": server.replace("claims = jwt.decode(", "claims = {'exp': 9e9} or jwt.decode(") })
    const careless = await refusal(checkTool(folder, quiet))
    for (const what of ["has run out", "for another tenant's server", "of another issuer", "signed with another key"]) {
      expect(careless).toMatch(new RegExp(`it lets a caller in with a token .*${what}`))
    }
    // Only the expiry forgotten: only that is said.
    await write(folder, {
      "server.py": server.replace(`options={"require"`, `options={"verify_exp": False, "require"`)
        .replace(`expires_at=claims["exp"]`, "expires_at=None")
    })
    expect(await refusal(checkTool(folder, quiet))).toMatch(
      /One problem:\n- it lets a caller in with a token that has run out$/
    )
  })

  it("notices a function that is no longer what was reviewed, and a new draft puts it right", async () => {
    const { folder, id } = await tool("changed")
    const before = await text(folder, "tool.py")
    await write(folder, {
      "tool.py": before.replace(
        `Field(description="Two letter country code, such as IT")],
) -> Split:`,
        `Field(description="Two letter country code, such as IT")],
    reduced: bool = False,
) -> Split:`
      ).replace("TOOLS = [split_vat]", `${TWO_FUNCTIONS}\nTOOLS = [split_vat, double]`)
    })
    expect(await refusal(checkTool(folder, quiet))).toMatch(
      /the server is not what manifest\.json says: input schema of split_vat changed\. .* run draft-manifest/
    )
    const drafted = await ok(writeDraft(folder, quiet))
    expect(drafted).toContain("split_vat: also takes reduced, which you had left out: agents are not told of it")
    expect(drafted).toContain(`Yours to decide, where it says TODO: ${id}.double`)
    // What was decided stands, so only the new function waits for a person.
    expect(await refusal(checkTool(folder, quiet))).not.toMatch(/split_vat: (sideEffect|capability)/)
    await change(join(folder, "manifest.json"), (m) => ({ ...m, tools: m.tools.slice(0, 1) }))
    expect(await ok(checkTool(folder, quiet))).toContain(
      "the server also offers double, which manifest.json leaves out"
    )
  })

  it("says why a server does not stay up, and why an image is not built", async () => {
    const { folder } = await tool("down", { "tool.py": `import os\nKEY = os.environ["SHOP_KEY"]\nTOOLS = []\n` })
    const said = await refusal(checkTool(folder, quiet))
    expect(said).toContain("the server does not stay up")
    expect(said).toContain("KeyError: 'SHOP_KEY'")
    await write(folder, { Dockerfile: "FROM scratch\nCOPY nothing /\n" })
    expect(await refusal(checkTool(folder, quiet))).toMatch(/the image could not be built:[\s\S]*nothing/)
  })

  it("leaves nothing behind when it is stopped", async () => {
    const { folder, id } = await tool("stopped")
    const stop = new AbortController()
    const left = async () => [
      await docker("ps", "-aq", "--filter", `name=author-${id}`),
      await docker("network", "ls", "-q", "--filter", `name=author-${id}`)
    ]
    let during: string[] = []
    const say = (line: string) =>
      line.startsWith("calling")
        ? Effect.promise(async () => {
          during = await left()
          stop.abort()
        })
        : Effect.void
    await Effect.runPromiseExit(checkTool(folder, { say }), { signal: stop.signal })
    expect(during.every((x) => x !== "")).toBe(true)
    expect(await left()).toEqual(["", ""])
  })
})

describe("the skill's example", { timeout: 60_000 }, () => {
  it("is a tool that passes, made in the steps the skill gives", async () => {
    const skill = await readFile(new URL("../../../.claude/skills/write-tool/SKILL.md", import.meta.url), "utf8")
    const { decided, ...parts } = guideExample(skill)
    const id = JSON.parse(parts["entry.json"]!).id
    const folder = join(await temporary(), id)
    await ok(newTool(folder))
    await write(folder, parts)
    expect(await refusal(checkTool(folder, quiet))).toContain(
      `calls ${id}.send_reminder, which manifest.json does not have`
    )
    expect(await refusal(writeDraft(folder, quiet))).toContain("secret invoice-mail-password is not configured")
    process.env["SECRET_INVOICE_MAIL_PASSWORD"] = "not-a-real-one"
    try {
      await ok(writeDraft(folder, quiet))
      await change(join(folder, "manifest.json"), (m) => ({
        ...m,
        tools: m.tools.map((t: object) => ({ ...t, ...JSON.parse(decided!) }))
      }))
      const said = await ok(checkTool(folder, quiet))
      expect(said).toContain(
        `changes  ${id}.send_reminder(invoice, to, amount) (confidential, for agents with reminders.send)`
      )
      expect(said).toContain("a person approves each call and sees amount as the amount; sent at most once")
      expect(said).toContain("reaches  the internet")
      expect(said).toContain("so its examples were not run: --writes runs them, for real")
    } finally {
      delete process.env["SECRET_INVOICE_MAIL_PASSWORD"]
    }
  })
})
