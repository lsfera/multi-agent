export * from "./catalog"
export * from "./entry"
export * from "./install"
export * from "./manifest"
export * from "./oauth"
export { draftFromRegistry, RegistryLookupError, template } from "./registry"
export * from "./rest/definition"
export * from "./rest/openapi"
export { isInternalAddress } from "./rest/outbound"
export { formOf, keepOf, nest, scaled, segmentsOf } from "./rest/request"
export { bodyFor, type RestServerOptions, serveRest, urlFor } from "./rest/server"
export * from "./serve"

/** The repository's own catalog. */
export const catalogRoot = new URL("../../../mcp-catalog", import.meta.url).pathname
