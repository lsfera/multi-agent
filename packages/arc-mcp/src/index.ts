export * from "./catalog"
export * from "./entry"
export * from "./install"
export * from "./manifest"
export * from "./oauth"
export { draftFromRegistry, RegistryLookupError, template } from "./registry"

/** The repository's own catalog. */
export const catalogRoot = new URL("../../../mcp-catalog", import.meta.url).pathname
