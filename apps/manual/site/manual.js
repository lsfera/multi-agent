// @ts-check
// The one script of the manual's pages: its search. Without it everything else works.
import { find } from "./search.js"

const form = /** @type {HTMLFormElement} */ (document.querySelector("form.search"))
const input = /** @type {HTMLInputElement} */ (form.querySelector("input"))
const list = /** @type {HTMLElement} */ (document.getElementById("found"))
form.hidden = false

/** What there is to find, read once, when somebody is about to search. @type {Promise<import("./search.js").Entry[]> | undefined} */
let entries
const read = () =>
  entries ??= fetch(new URL("./search.json", import.meta.url)).then((r) => {
    if (!r.ok) throw new Error(`search.json: ${r.status}`)
    return r.json()
  }).catch((e) => {
    entries = undefined // asked again with the next letter
    throw e
  })

/** @param {string} tag @param {string} text */
const made = (tag, text) => Object.assign(document.createElement(tag), { textContent: text })

const show = async () => {
  const question = input.value.trim()
  if (question === "") {
    hide()
    return
  }
  /** @type {Array<Node>} */
  let shown
  try {
    const found = find(await read(), question)
    // Something else was typed meanwhile, or nobody is there any more.
    if (input.value.trim() !== question || !form.contains(document.activeElement)) return
    shown = found.map(({ entry, snippet }) => {
      const link = document.createElement("a")
      link.href = new URL(entry.href, import.meta.url).href
      link.append(made("strong", entry.under ? `${entry.page}: ${entry.under}` : entry.page))
      const line = document.createElement("span")
      line.append(...snippet.map((p) => p.hit ? made("mark", p.text) : document.createTextNode(p.text)))
      link.append(line)
      return link
    })
    if (shown.length === 0) shown = [made("p", "Nothing in the manual has these words.")]
  } catch {
    shown = [made("p", "The search cannot be reached. Try again, or choose a chapter.")]
  }
  list.replaceChildren(...shown)
  list.hidden = false
}
const hide = () => {
  list.hidden = true
}
const close = () => {
  input.value = ""
  hide()
}

input.addEventListener("focus", () => {
  void read().catch(() => {})
  void show() // what was asked before, when somebody comes back to it
})
input.addEventListener("input", () => void show())
form.addEventListener("submit", (e) => {
  e.preventDefault()
  void show().then(() => list.querySelector("a")?.click())
})
form.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    close()
    return
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
  const stops = [input, ...list.querySelectorAll("a")]
  const at = stops.indexOf(/** @type {HTMLInputElement} */ (document.activeElement))
  const to = stops[at + (e.key === "ArrowDown" ? 1 : -1)]
  if (list.hidden || !to) return
  e.preventDefault()
  to.focus()
})
// A place on the same page: the list goes, and the page is there.
list.addEventListener("click", close)
document.addEventListener("click", (e) => {
  if (!form.contains(/** @type {Node} */ (e.target))) hide()
})
// Left by the Tab key. Not when the focus goes nowhere: Safari gives a link that is pressed none, and it has to stay for that.
form.addEventListener("focusout", (e) => {
  if (e.relatedTarget !== null && !form.contains(/** @type {Node} */ (e.relatedTarget))) hide()
})
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide()
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || document.activeElement === input) return
  e.preventDefault()
  input.focus()
})
