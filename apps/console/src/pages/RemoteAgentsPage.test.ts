// The form of a remote agent through its view: what a person sees, and what is asked of the API when they press.
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { describe, it } from "vitest"
import { ApiFailure } from "../api/Api"
import { ReadCard, SavePeer } from "../api/commands"
import { savedText } from "./remoteAgents"
import { RemoteAgentForm } from "./RemoteAgentsPage"

const CARD = "https://agents.example/.well-known/agent-card.json"
const OTHER = "https://other.example/card.json"
const keys = [{ secret: "a2a-acme-stock", hosts: ["agents.example"] }]
const card = {
  ok: true as const,
  name: "Stock <b>keeper</b>",
  description: "I keep the stock.",
  wantsToken: true,
  skills: [{ id: "stock-check", name: "Stock check", description: "Give a product code." }]
}

const address = HtmlLocator.label("Address of its agent card")
const token = HtmlLocator.label("Token it is asked with", { exact: false })
const id = HtmlLocator.label("Id")
const told = HtmlLocator.label("What your agents are told it does")
const sent = HtmlLocator.label("What may be sent to it", { exact: false })
const byHand = HtmlLocator.label("Skill, typed by hand")
const read = HtmlLocator.role("button", { name: "Read the card" })
const save = HtmlLocator.role("button", { name: "Save remote agent" })
const skill = HtmlLocator.role("radio", { name: /Stock check/ })
const says = HtmlLocator.role("heading", { name: "What it says" })
const alert = HtmlLocator.role("alert")

const scene = (test: (s: Effect.Success<ReturnType<typeof make>>) => void) =>
  Effect.runPromise(Effect.scoped(Effect.map(make(), test)))
const make = () => HtmlScene.make(RemoteAgentForm, { keys, taken: ["stock"], initial: null })

describe("the form of a remote agent", () => {
  it("shows what a card says as text, fills in from the chosen skill, and sends that", () =>
    scene((s) => {
      s.expect(read).toBeDisabled()
        .expect(save).toBeAbsent()
        .type(address, CARD)
        .click(read)
        .expectExact(ReadCard.make({ card: CARD }))
        .expect(read).toBeDisabled()
        .resolve(ReadCard, card)
        .expect(Locator.text("Stock <b>keeper</b>")).toExist()
        .expect(Locator.text(/asks its callers for a token/)).toExist()
        .change(token, "a2a-acme-stock")
        // The card stays: a token was what it asked for.
        .expect(says).toExist()
        .expect(Locator.text(/asks its callers for a token/)).toBeAbsent()
        .expect(id).toHaveValue("stock-b-keeper-b")
        .expect(told).toHaveValue("")
        .click(skill)
        .expect(told).toHaveValue("Give a product code.")
        .expect(save).toBeDisabled()
        .change(sent, "internal")
        .click(save)
        .expectExact(SavePeer.make({
          existing: false,
          peer: {
            id: "stock-b-keeper-b",
            card: CARD,
            skill: "stock-check",
            description: "Give a product code.",
            classification: "internal",
            timeoutSeconds: 600,
            secret: "a2a-acme-stock"
          }
        }))
        .resolve(SavePeer, { ok: true })
        .emitted({ _tag: "Saved", said: savedText("stock-b-keeper-b", []) })
    }))

  it("neither shows nor uses an answer for an address the person has since left", () =>
    scene((s) => {
      s.type(address, CARD)
        .click(read)
        .type(address, OTHER)
        .expect(read).toBeEnabled()
        .resolve(ReadCard, card)
        .expect(says).toBeAbsent()
        .expect(id).toHaveValue("")
        .expect(Locator.text(/read it again/)).toExist()
        .type(address, CARD)
        .expect(says).toExist()
    }))

  it("drops what a card filled in when the address is changed after it", () =>
    scene((s) => {
      s.type(address, CARD)
        .click(read)
        .resolve(ReadCard, card)
        .click(skill)
        .change(sent, "public")
        .expect(save).toBeEnabled()
        .type(address, OTHER)
        .expect(says).toBeAbsent()
        .expect(id).toHaveValue("")
        .expect(byHand).toHaveValue("")
        .expect(told).toHaveValue("")
        .expect(save).toBeDisabled()
    }))

  it("says why a card was not read, and takes the skill typed by hand", () =>
    scene((s) => {
      s.type(address, CARD)
        .click(read)
        .resolve(ReadCard, { ok: false, reason: "unanswered" })
        .expect(alert).toHaveText(
          "No worker of your organization took this up within 40 seconds. Ask whoever runs them."
        )
        .type(byHand, "stock-check")
        .type(id, "stock")
        .type(told, "Says what is in stock.")
        .change(sent, "public")
        // An id a remote agent has already.
        .expect(save).toBeDisabled()
        .type(id, "stock-desk")
        .click(save)
        .expectExact(SavePeer.make({
          existing: false,
          peer: {
            id: "stock-desk",
            card: CARD,
            skill: "stock-check",
            description: "Says what is in stock.",
            classification: "public",
            timeoutSeconds: 600
          }
        }))
        .fail(SavePeer, new ApiFailure({ status: 409, message: "a remote agent of git has this id" }))
        .expect(Locator.text("a remote agent of git has this id")).toHaveAttribute("role", "alert")
    }))

  it("says what the API refused to read, for that address only", () =>
    scene((s) => {
      s.type(address, CARD)
        .click(read)
        .fail(ReadCard, new ApiFailure({ status: 400, message: "the address is not allowed" }))
        .expect(alert).toHaveText("the address is not allowed")
        .type(address, OTHER)
        .expect(alert).toBeAbsent()
    }))

  it("neither reads nor saves with a token that may not go to the host, and never leaves it out", () =>
    scene((s) => {
      s.type(address, CARD)
        .change(token, "a2a-acme-stock")
        .click(read)
        .expectExact(ReadCard.make({ card: CARD, secret: "a2a-acme-stock" }))
        .resolve(ReadCard, card)
        .click(skill)
        .change(sent, "public")
        .type(address, OTHER)
        .expect(alert).toHaveText(
          "The token a2a-acme-stock may not be sent to other.example. Choose another, or No token."
        )
        .expect(token).toHaveValue("a2a-acme-stock")
        .expect(read).toBeDisabled()
        .expect(save).toBeDisabled()
    }))

  it("says whom to ask when a card wants a token and none of the tenant's may go to its host", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const s = yield* HtmlScene.make(RemoteAgentForm, { keys: [], taken: [], initial: null })
      s.type(address, CARD)
        .click(read)
        .resolve(ReadCard, card)
        .expect(Locator.text(/none of yours may be sent to agents.example. Ask whoever runs the platform/)).toExist()
        .expect(Locator.text(/Choose the one they gave you/)).toBeAbsent()
    }))))

  it("keeps the id it was saved with, and saves a change to the same remote agent", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const initial = {
        id: "stock",
        card: CARD,
        skill: "stock-check",
        description: "Says what is in stock.",
        classification: "internal" as const,
        timeoutSeconds: 3600,
        host: "agents.example",
        origin: "console" as const,
        ready: true,
        version: "sha256:0",
        usedBy: ["desk"]
      }
      const s = yield* HtmlScene.make(RemoteAgentForm, { keys, taken: [], initial })
      s.expect(id).toBeDisabled()
        .expect(byHand).toHaveValue("stock-check")
        .type(told, "Says what is in stock. Send a product code.")
        .click(HtmlLocator.role("button", { name: "Save changes" }))
        .expectExact(SavePeer.make({
          existing: true,
          peer: {
            id: "stock",
            card: CARD,
            skill: "stock-check",
            description: "Says what is in stock. Send a product code.",
            classification: "internal",
            timeoutSeconds: 3600
          }
        }))
        .resolve(SavePeer, { ok: true })
        .emitted({ _tag: "Saved", said: savedText("stock", ["desk"]) })
    }))))
})
