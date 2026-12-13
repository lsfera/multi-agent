export * from "./connector"
export * from "./source"

/** The repository's own data sources. */
export const dbCatalogRoot = new URL("../../../db-catalog", import.meta.url).pathname
