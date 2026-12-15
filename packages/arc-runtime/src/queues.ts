// Plain TypeScript: the control API imports it as well as the workers.

/**
 * The task queue of one tenant's runs. Each tenant's workers hold that tenant's keys, grants and database logins, so they
 * poll its queue and no other: a run never waits on a queue another tenant's worker takes work from.
 */
export const tenantQueue = (base: string, tenant: string) => `${base}.${tenant}`
