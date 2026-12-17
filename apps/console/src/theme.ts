import { Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// Light or dark. The system's setting decides until a person chooses; the choice is kept in this browser.

export const Theme = Schema.Literals(["system", "light", "dark"])
export type Theme = typeof Theme.Type

const KEY = "theme"

/** What was chosen here; anything else, or a browser that keeps nothing, follows the system. */
export const chosenTheme = (): Theme => {
  try {
    const kept = localStorage.getItem(KEY)
    return kept === "light" || kept === "dark" ? kept : "system"
  } catch {
    return "system"
  }
}

/** Puts the choice on the page, where the style sheet reads it. */
export const showTheme = (theme: Theme) => {
  if (theme === "system") delete document.documentElement.dataset["theme"]
  else document.documentElement.dataset["theme"] = theme
}

/** What is on the page: what was chosen, even where the browser could not keep it. */
const shownTheme = () => themeOf(document.documentElement.dataset["theme"])

const themeOf = (value: string | undefined): Theme => value === "light" || value === "dark" ? value : "system"

export class ChooseTheme extends Command.Service<ChooseTheme>()("console/ChooseTheme", {
  args: { theme: Theme }
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ theme }: { readonly theme: Theme }) =>
    Effect.sync(() => {
      showTheme(theme)
      try {
        localStorage.setItem(KEY, theme)
      } catch {
        // It still applies to this visit.
      }
    })
  ))
}

const ThemeMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, ChosenElsewhere: {} })

/** The choice of light or dark, wherever the person is: on the sign-in card and in the header. */
export const ThemePicker = Html.component({
  name: "ThemePicker",
  model: Schema.Struct({ theme: Theme }),
  message: ThemeMessage
}).make({
  init: () => ({ theme: shownTheme() }),
  update: {
    Picked: ($, { value }) => $.evolve({ theme: themeOf(value) }).run(ChooseTheme.make({ theme: themeOf(value) })),
    ChosenElsewhere: ($) => {
      const theme = chosenTheme()
      return $.evolve({ theme }).run(ChooseTheme.make({ theme }))
    }
  },
  // A choice made in another tab of this browser.
  subscriptions: () => [
    Subscription.make(
      "theme",
      Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
        Stream.filter((e) => e.key === KEY),
        Stream.map(() => ThemeMessage.ChosenElsewhere())
      )
    )
  ],
  view: (h, m) =>
    h.select.attr("aria-label", "Theme").value(m.theme)
      .on("change", ({ value }) => ThemeMessage.Picked({ value }))
      .children(
        h.option.attr("value", "system").children("System theme"),
        h.option.attr("value", "light").children("Light"),
        h.option.attr("value", "dark").children("Dark")
      )
})
