import { describe, it, expect } from "vitest";
import { visibleViews } from "./nav";

const user = (roles: Array<"approver" | "operator" | "tenant_admin">) => ({ id: "u", tenant: "t", roles, displayName: "U" });

describe("visibleViews", () => {
  it("shows one view per role", () => {
    expect(visibleViews(user(["approver"])).map((v) => v.id)).toEqual(["approver"]);
    expect(visibleViews(user(["operator"])).map((v) => v.id)).toEqual(["operator"]);
    expect(visibleViews(user(["tenant_admin"])).map((v) => v.id)).toEqual(["admin"]);
  });
  it("combines views for multi-role users", () => {
    expect(visibleViews(user(["approver", "operator"])).map((v) => v.id)).toEqual(["approver", "operator"]);
  });
  it("shows nothing without roles", () => {
    expect(visibleViews(user([]))).toEqual([]);
  });
});
