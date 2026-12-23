// Plain TypeScript: the control API imports it as well as the workers.

/**
 * The task queue of one tenant's runs. Each tenant's workers hold that tenant's keys, grants and database logins, so they
 * poll its queue and no other: a run never waits on a queue another tenant's worker takes work from.
 */
export const tenantQueue = (base: string, tenant: string) => `${base}.${tenant}`

const TENANT = "{tenant}"

/** Whether `TEMPORAL_NAMESPACE` gives each tenant a namespace of its own. */
export const isNamespacePerTenant = (pattern: string) => pattern.includes(TENANT)

/**
 * The Temporal namespace of one tenant's runs, from `TEMPORAL_NAMESPACE`: `agents-{tenant}` gives each its own, which is
 * what a credential can be held to; a plain name (`default`) is shared by all. Throws on a pattern or a tenant it cannot
 * make a name of. A misspelt `{tenant}` above all: taken as it stands, it would have the tenants share one.
 */
export const tenantNamespace = (pattern: string, tenant: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pattern.replaceAll(TENANT, "x"))) {
    throw new Error(`TEMPORAL_NAMESPACE is not a namespace, nor a pattern with {tenant}: "${pattern}"`)
  }
  if (!isNamespacePerTenant(pattern)) return pattern
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(tenant)) {
    throw new Error(`tenant "${tenant}" cannot be part of a namespace: lower-case letters, digits and hyphens only`)
  }
  const namespace = pattern.replaceAll(TENANT, tenant)
  // The server's own: a credential that names it opens every namespace.
  if (namespace === "temporal-system") throw new Error(`tenant "${tenant}" would have Temporal's own namespace`)
  return namespace
}
