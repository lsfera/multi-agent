import type { PeerView } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import {
  draftOf,
  formOf,
  hostOf,
  idFrom,
  kept,
  keyFits,
  missingOf,
  own,
  savedText,
  secondsOf,
  shown,
  withCard,
  withSkill
} from "./remoteAgents"

const CARD = "https://agents.example/.well-known/agent-card.json"
const OTHER = "https://other.example/card.json"
const keys = [
  { secret: "a2a-acme-stock", hosts: ["agents.example"] },
  { secret: "a2a-acme-docs", hosts: ["docs.example"] }
]
const saved: PeerView = {
  id: "stock",
  card: CARD,
  skill: "stock-check",
  description: "Says what is in stock.",
  classification: "internal",
  timeoutSeconds: 7200,
  secret: "a2a-acme-stock",
  host: "agents.example",
  origin: "console",
  ready: true,
  version: "sha256:0",
  usedBy: []
}
const filled = () => ({
  ...formOf(null),
  card: CARD,
  id: own("stock"),
  skill: own("stock-check"),
  description: own("Says what is in stock."),
  classification: "internal" as const
})
const card = {
  ok: true as const,
  name: "Stock keeper",
  description: "I keep the stock.",
  wantsToken: false,
  skills: [
    { id: "stock-check", name: "Stock check", description: "Give a product code." },
    { id: "reorder", name: "Reorder", description: "Orders more." }
  ]
}
const [check, reorder] = card.skills as [typeof card.skills[0], typeof card.skills[0]]

describe("what the form starts with", () => {
  it("starts empty, with no token and nothing decided about what may be sent", () => {
    const form = formOf(null)
    expect(form.card).toBe("")
    expect(form.secret).toBe("")
    expect(form.classification).toBe("")
    expect([form.time, form.unit]).toEqual(["10", "minutes"])
  })

  it("is filled in with what is saved", () => {
    const form = formOf(saved)
    expect(form).toMatchObject({ card: CARD, secret: "a2a-acme-stock", classification: "internal" })
    expect([form.time, form.unit]).toEqual(["2", "hours"])
    expect([form.id, form.skill, form.description]).toEqual([
      own("stock"),
      own("stock-check"),
      own("Says what is in stock.")
    ])
    expect(formOf({ ...saved, secret: undefined }).secret).toBe("")
  })

  it("says a saved time in minutes or hours, and saves it as it was", () => {
    expect([formOf({ ...saved, timeoutSeconds: 600 }).time, formOf({ ...saved, timeoutSeconds: 600 }).unit])
      .toEqual(["10", "minutes"])
    expect(formOf({ ...saved, timeoutSeconds: 90 }).time).toBe("1.5")
    const changed = []
    for (let s = 1; s <= 86_400; s++) {
      if (secondsOf(formOf({ ...saved, timeoutSeconds: s })) !== s) changed.push(s)
    }
    expect(changed).toEqual([])
  })
})

describe("what the form sends", () => {
  it("sends what was written, trimmed, and no secret when no token was chosen", () => {
    const form = {
      ...filled(),
      card: ` ${CARD} `,
      skill: own(" stock-check "),
      description: own(" Says what is in stock. "),
      time: "2",
      unit: "hours" as const
    }
    expect(draftOf(form, keys, [])).toStrictEqual({
      id: "stock",
      card: CARD,
      skill: "stock-check",
      description: "Says what is in stock.",
      classification: "internal",
      timeoutSeconds: 7200
    })
  })

  it("sends the secret's name when it may go to the card's host", () => {
    expect(draftOf({ ...filled(), secret: "a2a-acme-stock" }, keys, [])?.secret).toBe("a2a-acme-stock")
  })

  it("never drops a chosen token to save: one that may not go to the host stops it", () => {
    const form = { ...filled(), secret: "a2a-acme-docs" }
    expect(keyFits(form, keys)).toBe(false)
    expect(draftOf(form, keys, [])).toBeUndefined()
    expect(missingOf(form, keys, [])).toEqual(["a token that may be sent to this host, or No token"])
    // Also one that the tenant may no longer send anywhere.
    expect(draftOf({ ...filled(), secret: "gone" }, keys, [])).toBeUndefined()
  })

  it("says all that is missing, and sends nothing until then", () => {
    expect(missingOf(formOf(null), keys, [])).toEqual([
      "the address of its agent card",
      "an id",
      "a skill",
      "what your agents are told",
      "what may be sent to it"
    ])
    expect(draftOf(formOf(null), keys, [])).toBeUndefined()
    expect(missingOf(filled(), keys, [])).toEqual([])
  })

  it("takes an address of http or https with no name or password in it", () => {
    expect(hostOf(` ${CARD} `)).toBe("agents.example")
    expect(hostOf("http://127.0.0.1:8080/card")).toBe("127.0.0.1")
    for (const bad of ["", "agents.example", "ftp://agents.example", "https://a:b@agents.example", "https://"]) {
      expect(hostOf(bad)).toBe("")
    }
  })

  it("holds an id to its letters and to those nobody has", () => {
    for (const id of ["Stock", "1stock", "stock desk", "a".repeat(41)]) {
      expect(missingOf({ ...filled(), id: own(id) }, keys, [])).toEqual([
        "an id of small letters, digits and dashes that begins with a letter, 40 at most"
      ])
    }
    expect(missingOf(filled(), keys, ["stock"])).toEqual(["an id no remote agent has"])
  })

  it("takes a time above zero and of a day at most", () => {
    for (
      const [time, unit] of [["", "minutes"], ["0", "minutes"], ["-1", "hours"], ["soon", "hours"], ["25", "hours"]]
    ) {
      const form = { ...filled(), time: time!, unit: unit as "minutes" | "hours" }
      expect(secondsOf(form)).toBeUndefined()
      expect(missingOf(form, keys, [])).toEqual(["a time for a task, 24 hours at most"])
    }
    expect(secondsOf({ ...filled(), time: "24", unit: "hours" })).toBe(86_400)
    expect(secondsOf({ ...filled(), time: "0.5", unit: "minutes" })).toBe(30)
  })
})

describe("what a card fills in", () => {
  const typed = { ...formOf(null), card: CARD }

  it("names it after the card, with an id nobody has", () => {
    expect(kept(withCard(typed, card, []).id, typed)).toBe("stock-keeper")
    expect(kept(withCard(typed, card, ["stock-keeper"]).id, typed)).toBe("stock-keeper-2")
    expect(idFrom("42 things", [])).toBe("things")
    expect(idFrom("!!!", [])).toBe("")
    expect(idFrom("a".repeat(60), ["a".repeat(37)])).toHaveLength(39)
  })

  it("keeps an id a person wrote", () => {
    expect(withCard({ ...typed, id: own("desk") }, card, []).id).toEqual(own("desk"))
  })

  it("starts what the agents are told as the skill's own description", () => {
    const form = withSkill(typed, check)
    expect(kept(form.skill, form)).toBe("stock-check")
    expect(kept(form.description, form)).toBe("Give a product code.")
    expect(kept(withSkill(form, reorder).description, form)).toBe("Orders more.")
  })

  it("keeps what a person told them in their own words", () => {
    const form = withSkill({ ...typed, description: own("My words.") }, check)
    expect(form.description).toEqual(own("My words."))
  })

  it("does not use for one address what the card at another filled in", () => {
    const form = withSkill(withCard(typed, card, []), check)
    const moved = { ...form, card: OTHER }
    expect([kept(moved.id, moved), kept(moved.skill, moved), kept(moved.description, moved)]).toEqual(["", "", ""])
    expect(missingOf({ ...moved, classification: "public" }, keys, [])).toEqual([
      "an id",
      "a skill",
      "what your agents are told"
    ])
  })
})

describe("the answer to reading a card", () => {
  const read = { card: CARD, secret: "", result: card, error: null }
  const form = { ...formOf(null), card: CARD }

  it("is shown for the address it was read at", () => {
    expect(shown(read, form)).toBe(read)
    expect(shown(read, { ...form, card: ` ${CARD} ` })).toBe(read)
    expect(shown(null, form)).toBeNull()
  })

  it("is not shown once the address is another", () => {
    expect(shown(read, { ...form, card: OTHER })).toBeNull()
    expect(shown({ ...read, result: null, error: "Refused" }, { ...form, card: `${CARD}x` })).toBeNull()
  })

  it("keeps a card when a token is chosen after it, but not a failure of another token", () => {
    const chosen = { ...form, secret: "a2a-acme-stock" }
    expect(shown(read, chosen)).toBe(read)
    expect(shown({ ...read, result: { ok: false, reason: "refused", status: 401 } }, chosen)).toBeNull()
    expect(shown({ ...read, result: null, error: "Not permitted" }, chosen)).toBeNull()
  })
})

describe("after saving", () => {
  it("says the next step", () => {
    expect(savedText("stock", [])).toBe(
      "Saved stock. Next: name it in an agent, under Agents, so that the agent may ask it."
    )
    expect(savedText("stock", ["desk"])).toBe(
      "Saved stock. If you changed anything, a manager has to admit the jobs whose agent asks it again."
    )
  })
})
