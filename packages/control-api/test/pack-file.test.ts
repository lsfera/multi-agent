// A pack as one file (docs/agent-packs-plan.md, decision 7): a zip of its folder, uploaded by a tenant admin. What this
// relies on of Node's zip reader, which is marked experimental, is what is tested here.
import { testPacksRoot } from "@agent-platform/testing"
import { Effect } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { buffer } from "node:stream/consumers"
import { createZipArchive, ZipEntry } from "node:zlib"
import { describe, expect, it } from "vitest"
import { packFromZip } from "../src/catalog/pack-file"
import { packVersion } from "../src/domain/versions"
import { address, packs, setupWith } from "./support/packs"
import { freshTemporal } from "./support/temporal"

const temporal = await freshTemporal()
const setup = setupWith(temporal.controller)
const desk = packs.list().find((p) => p.id === "parcel-desk")!

type Files = Record<string, string | Uint8Array>
/** The files of a test pack, by path. */
const folder = async (id: string): Promise<Files> => {
  const root = join(testPacksRoot, id)
  const all = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())
  return Object.fromEntries(
    await Promise.all(all.map(async (e) => {
      const path = join(e.parentPath, e.name)
      return [relative(root, path), await readFile(path, "utf8")] as const
    }))
  )
}
const bytes = (x: string | Uint8Array) => typeof x === "string" ? new TextEncoder().encode(x) : x
const entries = (files: Files) => Promise.all(Object.entries(files).map(([name, x]) => ZipEntry.create(name, bytes(x))))
const archive = (all: readonly ZipEntry[]) => buffer(createZipArchive(all))
const zip = async (files: Files) => archive(await entries(files))
const parcelDesk = await folder("parcel-desk")
/** The same pack under another id, which git does not have. */
const ownDesk = (over: (files: Files) => Files = (f) => f): Files => {
  const manifest = { ...JSON.parse(parcelDesk["pack.json"] as string), id: "own-desk", title: "Own desk" }
  return over({ ...parcelDesk, "pack.json": JSON.stringify(manifest) })
}
const refusal = (file: Uint8Array) => Effect.runPromise(Effect.flip(packFromZip(file))).then((e) => e.message)

describe("a pack in a zip", () => {
  it("is the same pack as its folder in git", async () => {
    expect(await Effect.runPromise(packFromZip(await zip(parcelDesk)))).toEqual(desk)
    expect(packVersion(desk).hash).toBe(desk.hash)
  })

  it("may be zipped with its folder, by a Mac as well", async () => {
    const inFolder = Object.fromEntries(Object.entries(parcelDesk).map(([p, x]) => [`Parcel desk/${p}`, x]))
    const file = await archive([
      await ZipEntry.create("Parcel desk/", new Uint8Array()),
      await ZipEntry.create("Parcel desk/agents/", new Uint8Array()),
      ...(await entries({
        ...inFolder,
        "Parcel desk/.DS_Store": "x",
        "Parcel desk/agents/.DS_Store": "x",
        "__MACOSX/Parcel desk/._pack.json": "x"
      }))
    ])
    expect((await Effect.runPromise(packFromZip(file))).hash).toBe(desk.hash)
  })

  it("is refused with everything that is wrong with its files", async () => {
    const said = await refusal(
      await zip({
        ...parcelDesk,
        "notes.txt": "x",
        "../escape.json": "{}",
        "agents/parcel-reader.spec.json": "{",
        "jobs/late-parcels.job.json": "{}"
      })
    )
    expect(said).toMatch(/^parcel-desk: /)
    expect(said).toContain("notes.txt is not part of a pack")
    expect(said).toContain("../escape.json is not part of a pack")
    expect(said).toContain("agents/parcel-reader.spec.json: ")
    expect(said).toContain("jobs/late-parcels.job.json: ")
  })

  it("is refused when it is no zip, is cut short, or was changed", async () => {
    const good = await zip(parcelDesk)
    expect(await refusal(new Uint8Array())).toMatch(/^the file: /)
    expect(await refusal(bytes("{}"))).toMatch(/^the file: /)
    expect(await refusal(good.subarray(0, good.length / 2))).toMatch(/^the file: /)
    const stored = await archive([await ZipEntry.create("pack.json", bytes(`{"id":"a"}`), { method: "store" })])
    const changed = Buffer.from(stored)
    changed[changed.indexOf(`"a"`) + 1] = 0x62
    expect(await refusal(changed)).toContain("pack.json cannot be read")
  })

  it("is refused when it is too large unpacked, whatever it says of itself", async () => {
    const blank = new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20)
    const large = await zip({ ...parcelDesk, "skills/postage-rules/SKILL.md": blank })
    expect(large.length).toBeLessThan(50_000)
    expect(await refusal(large)).toContain("larger than 4 MiB unpacked")
    // The same file, now saying in both of its headers that it is small.
    const lying = Buffer.from(large)
    for (const [mark, at] of [["PK\x01\x02", 24], ["PK\x03\x04", 22]] as const) {
      for (let i = lying.indexOf(mark, 0, "latin1"); i >= 0; i = lying.indexOf(mark, i + 4, "latin1")) {
        if (lying.readUInt32LE(i + at) === blank.length) lying.writeUInt32LE(10, i + at)
      }
    }
    expect(await refusal(lying)).toContain("skills/postage-rules/SKILL.md cannot be read")
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`agents/a${i}.spec.json`, "{}"]))
    expect(await refusal(await zip(many))).toContain("more than 200 files")
  })

  it("is refused with a link, a file twice, or what the database could not hold", async () => {
    const good = await entries(parcelDesk)
    expect(await refusal(await archive([...good, ZipEntry.createSymlink("agents/x.spec.json", "/etc/passwd")])))
      .toContain("agents/x.spec.json is not a plain file")
    expect(await refusal(await archive([...good, await ZipEntry.create("pack.json", bytes("{}"))])))
      .toContain("the file holds pack.json twice")
    const skill = "skills/postage-rules/SKILL.md"
    expect(await refusal(await zip({ ...parcelDesk, [skill]: new Uint8Array([0xff, 0xfe, 0x41]) })))
      .toContain(`${skill} is not text`)
    expect(await refusal(await zip({ ...parcelDesk, [skill]: `${parcelDesk[skill]}\0` })))
      .toContain(`${skill} holds a character that cannot be stored`)
    const document = "integrations/parcels.openapi.json"
    for (const bad of [`"\\u0000"`, `"\\ud800"`, `{"\\u0000":1}`]) {
      expect(await refusal(await zip({ ...parcelDesk, [document]: `{"x":${bad}}` })), bad)
        .toContain(`${document} holds a character that cannot be stored`)
    }
    const deep = `${"[".repeat(500_000)}${"]".repeat(500_000)}`
    expect(await refusal(await zip({ ...parcelDesk, [document]: deep }))).toContain(`${document} is nested more than`)
  })
})

describe("a file made to be expensive", () => {
  const manifest = JSON.parse(parcelDesk["pack.json"] as string)
  const agent = JSON.parse(parcelDesk["agents/parcel-reader.spec.json"] as string)
  const api = JSON.parse(parcelDesk["integrations/parcels.json"] as string)
  const names = Array.from({ length: 300_000 }, (_, i) => i.toString(36))
  it.each<[string, Files]>([
    ["names in what it requires", {
      "pack.json": JSON.stringify({ ...manifest, requires: { ...manifest.requires, tools: names } })
    }],
    ["settings", {
      "pack.json": JSON.stringify({
        ...manifest,
        settings: names.slice(0, 40_000).map((id) => ({ id: `s-${id}`, label: "x", kind: "model" }))
      })
    }],
    ["tools of an agent", { "agents/parcel-reader.spec.json": JSON.stringify({ ...agent, tools: names }) }],
    ["operations", {
      "integrations/parcels.json": JSON.stringify({
        ...api,
        operations: names.slice(0, 25_000).map((id) => ({ id, description: "d", classification: "public" }))
      }),
      "integrations/parcels.openapi.json": JSON.stringify({
        openapi: "3.0.0",
        info: { title: "x" },
        paths: Object.fromEntries(names.slice(0, 25_000).map((id) => [`/${id}`, { get: { operationId: id } }]))
      })
    }]
  ])("is answered soon and briefly: %s", async (_, over) => {
    const file = await zip({ ...parcelDesk, ...over })
    const before = performance.now()
    const said = await refusal(file)
    // Far more than it takes, and far less than looking through all the names for each of them does.
    expect(performance.now() - before).toBeLessThan(5_000)
    expect(said.length).toBeLessThan(30_000)
  })
})

describe("uploading a pack", () => {
  it("keeps it for its tenant alone, to preview and install like one in git", async () => {
    const t = await setup()
    const sent = await t.upload(await zip(ownDesk()))
    expect(sent.status).toBe(200)
    const { hash, id } = await sent.json() as { id: string; hash: string }
    expect(id).toBe("own-desk")
    const seen = (await t.list("mia")).packs.find((p) => p.id === "own-desk")!
    expect(seen).toMatchObject({ hash, origin: "file", uploadedBy: "carol", uploadedAt: expect.any(String) })
    expect((await t.list()).packs.find((p) => p.id === "parcel-desk")).toMatchObject({ origin: "git" })
    // Nobody reviewed it in git, so the preview shows all that its agents would be told.
    const plan = await t.plan("own-desk", { address })
    expect(plan.pack.origin).toBe("file")
    expect(plan.blockers).toEqual([])
    expect(plan.texts).toEqual([
      { kind: "skill", id: "postage-rules", text: desk.skills[0]!.text },
      ...["parcel-payer", "parcel-reader", "parcel-lead"].map((a) => ({
        kind: "agent",
        id: a,
        text: desk.agents.find((x) => x.id === a)!.instructions
      }))
    ])

    expect((await t.list("zed")).packs.map((p) => p.id)).toEqual(["parcel-audit", "parcel-desk"])
    for (const step of ["plan", "install"]) {
      const body = { settings: { address }, plan: plan.hash }
      expect((await t.call("POST", `/api/packs/own-desk/${step}`, "zed", body)).status).toBe(404)
    }
    expect((await t.call("DELETE", "/api/packs/own-desk/file", "zed")).status).toBe(404)

    await t.ok("POST", "/api/packs/own-desk/install", "carol", { settings: { address }, plan: plan.hash })
    expect((await t.list()).installed).toMatchObject([{ packId: "own-desk", hash, origin: "file" }])
    // The other pack brings the same parts, so it is told whose they are.
    expect((await t.plan("parcel-desk", { address })).blockers.map((b) => b.reason)).toContain(
      "an agent with this id already exists, from pack own-desk"
    )
  })

  it("keeps no more than 20, however many are sent at once", async () => {
    const t = await setup()
    const named = (i: number) =>
      zip(ownDesk((f) => ({
        ...f,
        "pack.json": JSON.stringify({ ...JSON.parse(f["pack.json"] as string), id: `desk-${i}` })
      })))
    const files = await Promise.all(Array.from({ length: 24 }, (_, i) => named(i)))
    const sent = await Promise.all(files.map((file) => t.upload(file)))
    expect(sent.filter((r) => r.status === 200)).toHaveLength(20)
    expect((await t.list()).packs.filter((p) => p.origin === "file")).toHaveLength(20)
  })

  it("keeps nothing of a file it refuses, and says why", async () => {
    const t = await setup()
    const before = await t.rows()
    const wrong = await t.reason(await t.upload(await zip(ownDesk((f) => ({ ...f, "a.txt": "", "b.txt": "" })))))
    expect(wrong).toEqual([400, "own-desk: a.txt is not part of a pack; b.txt is not part of a pack"])
    expect(await t.reason(await t.upload(await zip(parcelDesk)))).toEqual([409, "parcel-desk is a pack in git"])
    expect((await t.upload(new Uint8Array(1024 * 1024 + 1))).status).toBe(413)
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.upload(await zip(ownDesk()), user)).status, user).toBe(403)
    }
    expect(await t.rows()).toEqual(before)
  })

  it("takes a newer file of the same id, and leaves what is installed as it is", async () => {
    const t = await setup()
    await t.upload(await zip(ownDesk()))
    const first = (await t.list()).packs.find((p) => p.id === "own-desk")!
    await t.upload(await zip(ownDesk())) // the same again is no news
    expect((await t.list()).packs.find((p) => p.id === "own-desk")).toEqual(first)
    expect((await t.install("own-desk", { address })).status).toBe(200)

    const skill = "skills/postage-rules/SKILL.md"
    await t.upload(await zip(ownDesk((f) => ({ ...f, [skill]: `${f[skill]}Be brief.\n` }))))
    const now = await t.list()
    expect(now.packs.filter((p) => p.id === "own-desk").map((p) => p.hash)).not.toEqual([first.hash])
    expect(now.installed.map((i) => i.hash)).toEqual([first.hash])
    // Both are kept, whatever happens to the file.
    await t.ok("DELETE", "/api/packs/own-desk/file", "carol")
    expect((await t.call("DELETE", "/api/packs/own-desk/file", "carol")).status).toBe(404)
    expect((await t.list()).packs.map((p) => p.id)).toEqual(["parcel-audit", "parcel-desk"])
    expect((await t.list()).installed).toHaveLength(1)
    expect(await t.ok("GET", "/api/definitions/versions/pack?name=own-desk", "carol")).toHaveLength(2)
    const { rows } = await t.pool.query("SELECT outcome FROM audit WHERE step = 'pack' ORDER BY seq")
    expect(rows.map((r) => r.outcome.replace(/ \(.*\)/, ""))).toEqual([
      "acme pack own-desk uploaded by carol",
      "acme pack own-desk installed from file by carol",
      "acme pack own-desk uploaded by carol",
      "acme pack own-desk file removed by carol"
    ])
  })

  it("gives way to a pack in git that comes later with its id", async () => {
    let inGit = packs.list().filter((p) => p.id !== "parcel-desk")
    const t = await setup({ packs: { list: () => inGit } })
    expect((await t.upload(await zip(parcelDesk))).status).toBe(200)
    expect((await t.list()).packs.map((p) => `${p.id} ${p.origin}`)).toEqual(["parcel-audit git", "parcel-desk file"])
    inGit = packs.list()
    expect((await t.list()).packs.map((p) => `${p.id} ${p.origin}`)).toEqual(["parcel-audit git", "parcel-desk git"])
  })

  it("lists one kept by a release that said less of its settings as this one does", async () => {
    const t = await setup()
    expect((await t.upload(await zip(ownDesk()))).status).toBe(200)
    const days = async () =>
      (await t.list()).packs.find((p) => p.id === "own-desk")!.settings.find((x) => x.id === "days")
    const now = await days()
    expect(now).toMatchObject({ kind: "input", type: "number" })
    const { rows: [kept] } = await t.pool.query("SELECT doc FROM pack_uploads")
    const settings = kept.doc.summary.settings.map(({ type: _, ...said }: { type?: string }) => said)
    await t.pool.query("UPDATE pack_uploads SET doc = $1", [
      JSON.stringify({ ...kept.doc, summary: { ...kept.doc.summary, settings } })
    ])
    expect(await days()).toEqual(now)
  })

  it("holds a pack kept by an earlier release to the rules of this one", async () => {
    const t = await setup()
    // As one uploaded when agents could have more steps and jobs run more often: it is kept with a hash that matches.
    const { hash: _, ...content } = desk
    const old = {
      ...content,
      id: "old-desk",
      agents: content.agents.map((a) => a.id === "parcel-reader" ? { ...a, limits: { ...a.limits, maxSteps: 90 } } : a),
      jobs: content.jobs.map((j) => j.id === "late-parcels" ? { ...j, schedule: { every: "5s", overlap: "skip" } } : j)
    }
    const keep = async (kept: object) => {
      const { canonicalHash } = await import("@agent-platform/arc-runtime")
      const hash = canonicalHash(kept)
      const at = "2026-12-01T10:00:00.000Z"
      await t.pool.query(
        "INSERT INTO definition_versions (tenant, kind, hash, name, content, created_by, created_at) VALUES ('acme','pack',$1,'old-desk',$2,'carol',$3)",
        [hash, JSON.stringify(kept), at]
      )
      // What that release showed in a list is not what this one shows, so it is made again from the pack.
      const doc = { tenant: "acme", id: "old-desk", hash, uploadedBy: "carol", uploadedAt: at, summary: { id: "x" } }
      await t.pool.query(
        "INSERT INTO pack_uploads VALUES ('acme','old-desk',$1) ON CONFLICT (tenant, id) DO UPDATE SET doc = EXCLUDED.doc",
        [JSON.stringify(doc)]
      )
    }
    await keep(old)
    expect((await t.list()).packs.find((p) => p.id === "old-desk")).toMatchObject({ title: desk.title, origin: "file" })
    const { blockers } = await t.plan("old-desk", { address })
    expect(blockers.map((b) => b.reason)).toEqual([
      "no more than 25 steps",
      expect.stringMatching(/^job late-parcels: .*every 1m/)
    ])
    expect(blockers.every((b) => b.kind === "rule" && b.solvedBy === "tenant_admin")).toBe(true) // who has the file
    // An API that is refused today is one thing to say among the others, and does not hide them.
    const [api] = content.integrations
    await keep({ ...old, integrations: [{ ...api, operations: [{ ...api!.operations[0], id: "gone" }] }] })
    const refused = (await t.plan("old-desk", {})).blockers
    expect(refused.filter((b) => b.kind === "rule").map((b) => b.reason)).toContain("parcels: no operation gone")
    expect(refused.map((b) => b.kind)).toContain("setting") // the address, which was not given
    expect((await t.install("old-desk", { address })).status).toBe(409)
    // One this release cannot read at all is left out, and the others still show.
    await keep({ ...old, agents: "none" })
    expect((await t.list()).packs.map((p) => p.id)).toEqual(["parcel-audit", "parcel-desk"])
    expect((await t.call("POST", "/api/packs/old-desk/plan", "carol", { settings: {} })).status).toBe(404)
  })
})
