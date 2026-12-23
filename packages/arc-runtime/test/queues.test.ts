import { describe, expect, it } from "vitest"
import { isNamespacePerTenant, tenantNamespace } from "../src"

describe("the Temporal namespace of a tenant", () => {
  it("is its own where the pattern names the tenant, also with Temporal Cloud's account at the end", () => {
    expect(isNamespacePerTenant("agents-{tenant}")).toBe(true)
    expect(tenantNamespace("agents-{tenant}", "acme")).toBe("agents-acme")
    expect(tenantNamespace("agents-{tenant}.a1b2c", "acme-eu")).toBe("agents-acme-eu.a1b2c")
  })

  it("is one for all where it does not, whatever the tenants are called", () => {
    expect(isNamespacePerTenant("default")).toBe(false)
    expect(tenantNamespace("default", "Acme & Sons")).toBe("default")
  })

  it.each(["", "agents-{tennant}", "agents-{Tenant}", "agents-{ tenant }", "agents-$TENANT", "a b", "-{tenant}"])(
    "refuses the pattern %j, rather than have every tenant share a namespace of that name",
    (pattern) => {
      expect(() => tenantNamespace(pattern, "acme")).toThrow("TEMPORAL_NAMESPACE")
    }
  )

  it.each(["", "Acme", "acme.globex", "-acme", "acme-", "a b", "acme/globex", "{tenant}"])(
    "refuses the tenant %j as part of a name",
    (tenant) => {
      expect(() => tenantNamespace("agents-{tenant}", tenant)).toThrow("cannot be part of a namespace")
    }
  )
})

it("never gives a tenant Temporal's own namespace, whose credential opens every other", () => {
  expect(() => tenantNamespace("{tenant}", "temporal-system")).toThrow("Temporal's own namespace")
  expect(() => tenantNamespace("{tenant}-system", "temporal")).toThrow("Temporal's own namespace")
})
