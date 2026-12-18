import { loadSource, type Source, sourceIds } from "@agent-platform/arc-db"
import { Effect } from "effect"
import { Unavailable } from "../domain/errors"

// The data sources in git (db-catalog/<id>/source.json), as the API needs them: what their queries are, offered to a
// tenant that has the source in scopes.json (`databases`), and the version a release that reads them is held to.

/** What the API knows of the data sources. Tests supply their own. */
export interface DataSourceCatalog {
  list(): readonly Source[]
}

export const noDataSources: DataSourceCatalog = { list: () => [] }

/** Reads db-catalog once, at startup: a bad source stops the API, as a bad catalog entry does. */
export const loadDataSources = (root: string) =>
  Effect.gen(function*() {
    const sources = yield* Effect.forEach(yield* sourceIds(root), (id) => loadSource(root, id))
    return { list: () => sources } satisfies DataSourceCatalog
  }).pipe(Effect.mapError((e) => new Unavailable({ cause: e.message })))
