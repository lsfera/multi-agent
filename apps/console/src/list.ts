/** How many cards a page of a list holds. */
export const PAGE_SIZE = 10

/** What a person typed, as the words that must all be found: case does not matter, order does not. */
export const wordsOf = (query: string): ReadonlyArray<string> =>
  query.trim().toLowerCase().split(/\s+/).filter((w) => w !== "")

/** Whether every word of the search is somewhere in the fields. No words: everything matches. */
export const matches = (query: string, fields: ReadonlyArray<string | undefined>): boolean => {
  const words = wordsOf(query)
  if (words.length === 0) return true
  const text = fields.filter((f): f is string => f !== undefined).join("\n").toLowerCase()
  return words.every((w) => text.includes(w))
}

export interface Paged<A> {
  readonly items: ReadonlyArray<A>
  /** The page shown, from 0: the one asked for, brought back into range when the list got shorter. */
  readonly page: number
  readonly pageCount: number
  readonly total: number
  /** The first and last place shown, from 1; both 0 for an empty list. */
  readonly from: number
  readonly to: number
}

/** One page of a list. A page past the end, or before the start, is the nearest one that exists. */
export const paginate = <A>(all: ReadonlyArray<A>, page: number, size: number = PAGE_SIZE): Paged<A> => {
  const pageCount = Math.max(1, Math.ceil(all.length / size))
  const asked = Number.isFinite(page) ? Math.trunc(page) : 0
  const shown = Math.min(Math.max(0, asked), pageCount - 1)
  const items = all.slice(shown * size, (shown + 1) * size)
  return {
    items,
    page: shown,
    pageCount,
    total: all.length,
    from: items.length === 0 ? 0 : shown * size + 1,
    to: shown * size + items.length
  }
}
