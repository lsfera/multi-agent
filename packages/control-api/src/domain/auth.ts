import { RoleSchema } from "@agent-platform/contracts"
import { Clock, Data, Effect, Option, Schema } from "effect"
import { createHmac, timingSafeEqual } from "node:crypto"
import { Unauthenticated, type Unavailable } from "./errors"
import { tenantId } from "./ids"
import type { User } from "./types"

// Authentication port. The dev authenticator (below) and the OIDC one (oidc.ts: Dex locally, the cloud
// identity provider in the cloud) implement it. Verification may do I/O (key fetch), hence an Effect.
export interface Authenticator {
  authenticate(authorizationHeader: string | undefined): Effect.Effect<User, Unauthenticated | Unavailable>
}

/**
 * Which way people sign in. An OpenID Connect issuer is OIDC. Without one, the demo accounts are served only when
 * asked for by name (AUTH_MODE=dev): an unset or misspelled setting must not open the API to anyone.
 */
export const authMode = (
  { issuer, mode }: { issuer: boolean; mode: string | undefined }
): "oidc" | "dev" | NoSignIn => {
  if (mode !== undefined && mode !== "" && mode !== "dev" && mode !== "oidc") {
    return new NoSignIn({ reason: `AUTH_MODE is "dev" or "oidc", not "${mode}"` })
  }
  if (issuer) return "oidc"
  return mode === "dev"
    ? "dev"
    : new NoSignIn({
      reason: "set OIDC_ISSUER to sign people in, or AUTH_MODE=dev for the demo accounts (development only)"
    })
}

export const isRole = Schema.is(RoleSchema)

/**
 * The identity provider's group of those who run the platform (INSTALLATION_GROUP). Unset or empty: there is none. It has to
 * be a group of its own: one that gives a role in a tenant would show every tenant to all who have that role there.
 */
export const installationGroup = (name: string | undefined): string | undefined | NoSignIn => {
  const group = name?.trim()
  if (!group) return undefined
  const role = /:([^:]*)$/.exec(group)?.[1]
  return role !== undefined && isRole(role)
    ? new NoSignIn({
      reason: `INSTALLATION_GROUP is "${group}", which gives people a role in a tenant: name a group of its own`
    })
    : group
}

/**
 * Where the API listens. The demo accounts let anyone who can reach it sign in, so in development it answers this
 * machine only; API_HOST widens that on purpose (a container that must reach it). With OIDC it listens on every interface.
 */
export const listenHost = (signIn: "oidc" | "dev", host: string | undefined): string | undefined =>
  host !== undefined && host !== "" ? host : signIn === "dev" ? "127.0.0.1" : undefined

export class NoSignIn extends Data.TaggedError("NoSignIn")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

export interface DevUser extends User {
  password?: never
}

const DevTokenSchema = Schema.Struct({ sub: Schema.String, exp: Schema.Number })

/** Dev only: HMAC-signed bearer tokens for a fixed set of demo users. NOT for production. */
export class DevAuthenticator implements Authenticator {
  constructor(private readonly secret: string, private readonly users: User[]) {}

  listUsers(): User[] {
    return this.users
  }

  /** Mints a token valid from `nowMs` (the caller reads the clock: the Effect `Clock` in a route). */
  issue(userId: string, nowMs: number, ttlMs = 8 * 3600_000): string | undefined {
    const user = this.users.find((u) => u.id === userId)
    if (!user) return undefined
    const body = Buffer.from(JSON.stringify({ sub: user.id, exp: nowMs + ttlMs })).toString("base64url")
    return `${body}.${this.sign(body)}`
  }

  authenticate(header: string | undefined): Effect.Effect<User, Unauthenticated> {
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const user = this.verify(header, now)
      return user ? Effect.succeed(user) : Effect.fail(new Unauthenticated())
    })
  }

  private verify(header: string | undefined, nowMs: number): User | undefined {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined
    if (!token) return undefined
    const [body, sig] = token.split(".")
    if (!body || !sig) return undefined
    const expected = Buffer.from(this.sign(body))
    const given = Buffer.from(sig)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined
    try {
      const claims = Schema.decodeUnknownOption(DevTokenSchema)(JSON.parse(Buffer.from(body, "base64url").toString()))
      if (Option.isNone(claims) || !(nowMs <= claims.value.exp)) return undefined // fail closed on a missing expiry
      return this.users.find((u) => u.id === claims.value.sub)
    } catch {
      return undefined
    }
  }

  private sign(body: string) {
    return createHmac("sha256", this.secret).update(body).digest("base64url")
  }
}

export const demoUsers: User[] = [
  { id: "alice", tenant: tenantId("acme"), roles: ["approver"], displayName: "Alice (approver)" },
  { id: "bob", tenant: tenantId("acme"), roles: ["operator"], displayName: "Bob (operator)" },
  { id: "mia", tenant: tenantId("acme"), roles: ["manager"], displayName: "Mia (manager)" },
  { id: "carol", tenant: tenantId("acme"), roles: ["tenant_admin"], displayName: "Carol (tenant admin)" },
  {
    id: "dave",
    tenant: tenantId("acme"),
    roles: ["approver", "operator"],
    displayName: "Dave (approver and operator, also a requester)"
  },
  {
    id: "zed",
    tenant: tenantId("globex"),
    roles: ["approver", "operator", "tenant_admin"],
    displayName: "Zed (other tenant)"
  },
  // Runs the platform and works for none of its tenants: has one of their own, with nothing in it.
  { id: "olga", tenant: tenantId("platform"), roles: [], installation: true, displayName: "Olga (runs the platform)" }
]
