// @ts-check
// The manual's search: which places of it a person's words lead to. Pure, so that it is tested without a browser.

/** @typedef {{ href: string, page: string, under?: string, text: string }} Entry */
/** @typedef {{ entry: Entry, snippet: ReadonlyArray<{ text: string, hit: boolean }> }} Found */

/** Words that nearly every question has, and that say nothing of what is asked. */
const COMMON = new Set(
  "a an and are be can cannot do does for from how i in is it my of on or something that the this to what when where which who why will with you your"
    .split(" ")
)

/** @param {string} text */
const plain = (text) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()

/** A word without its ending, so that "approve" finds "approving" and "runs" finds "run". @param {string} word */
export const stem = (word) => {
  const cut = word.length > 4 ? word.replace(/(ing|ed|es|al|s|e)$/, "") : word.replace(/s$/, "")
  const short = cut.length < 3 ? word : cut
  return /([^aeiou])\1$/.test(short) && short !== word ? short.slice(0, -1) : short
}

/** @param {string} text */
const wordsIn = (text) => plain(text).match(/[\p{L}\p{N}]+/gu) ?? []

/** How many words of a text begin with this one. @param {ReadonlyArray<string>} words @param {string} wanted */
const count = (words, wanted) => words.reduce((n, w) => n + (w.startsWith(wanted) ? 1 : 0), 0)

const AROUND = 70

/**
 * A few words of a text around the first that was asked for.
 * @param {string} text @param {ReadonlyArray<string>} wanted
 * @returns {Found["snippet"]}
 */
const snippetOf = (text, wanted) => {
  /** @type {Array<{ at: number, word: string, hit: boolean }>} */
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({
    at: m.index,
    word: m[0],
    hit: wanted.some((w) => plain(m[0]).startsWith(w))
  }))
  const first = words.find((w) => w.hit)?.at ?? 0
  const from = first <= AROUND ? 0 : words.find((w) => w.at >= first - AROUND)?.at ?? 0
  const end = words.filter((w) => w.at + w.word.length <= from + 2.4 * AROUND).at(-1)
  const to = end === undefined ? 0 : end.at + end.word.length
  /** @type {Array<{ text: string, hit: boolean }>} */
  const parts = []
  let done = from
  for (const w of words) {
    if (!w.hit || w.at < from || w.at + w.word.length > to) continue
    if (w.at > done) parts.push({ text: text.slice(done, w.at), hit: false })
    parts.push({ text: w.word, hit: true })
    done = w.at + w.word.length
  }
  if (to > done) parts.push({ text: text.slice(done, to), hit: false })
  if (from > 0) parts.unshift({ text: "… ", hit: false })
  if (to < text.length) parts.push({ text: " …", hit: false })
  return parts
}

/**
 * The places that have a word that was asked for, the best first. A word that few places have says more of what is meant
 * than one that is everywhere. A place that lacks some of the words ranks lower for it, but is not left out: "which key
 * is used" is a question for the chapter "Keys", which never says "used".
 * @param {ReadonlyArray<Entry>} entries @param {string} question @param {number} [most]
 * @returns {ReadonlyArray<Found>}
 */
export const find = (entries, question, most = 8) => {
  const asked = [...new Set(wordsIn(question))]
  const telling = asked.filter((w) => !COMMON.has(w))
  const wanted = [...new Set((telling.length > 0 ? telling : asked).map(stem))]
  const places = entries.map((entry) => ({
    entry,
    title: wordsIn(entry.under ?? entry.page),
    page: wordsIn(entry.page),
    text: wordsIn(entry.text)
  }))
  const words = wanted.map((w) => {
    const hits = places.map((p) => 12 * count(p.title, w) + 4 * count(p.page, w) + Math.log2(1 + count(p.text, w)))
    return { hits, weight: Math.log(1 + entries.length / (1 + hits.filter((n) => n > 0).length)) }
  })
  const all = words.reduce((sum, w) => sum + w.weight, 0)
  return places
    .map(({ entry }, at) => {
      let has = 0, score = 0
      for (const { hits, weight } of words) {
        const hit = hits[at] ?? 0
        score += hit * weight
        if (hit > 0) has += weight
      }
      return { entry, score: score * has / all }
    })
    .filter((s) => s.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, most)
    .map(({ entry }) => ({ entry, snippet: snippetOf(entry.text, wanted) }))
}
