import { Clock, Effect } from "effect"
import { createHmac, timingSafeEqual } from "node:crypto"
import { Unauthenticated, type Unavailable } from "./errors"
import { tenantId } from "./ids"
import type { User } from "./types"

// Authentication port. The dev authenticator (below) and the OIDC one (oidc.ts: Dex locally, the cloud
// identity provider in the cloud) implement it. Verification may do I/O (key fetch), hence an Effect.
export interface Authenticator {
  authenticate(authorizationHeader: string | undefined): Effect.Effect<User, Unauthenticated | Unavailable>
}

export interface DevUser extends User {
  password?: never
}

/** Dev only: HMAC-signed bearer tokens for a fixed set of demo users. NOT for production. */
export class DevAuthenticator implements Authenticator {
  constructor(private readonly secret: string, private readonly users: User[]) {}

  listUsers(): User[] {
    return this.users
  }

  /** Mints a token at the edge (dev login), so the wall clock is read here; pass `nowMs` to control it. */
  issue(userId: string, ttlMs = 8 * 3600_000, nowMs = Date.now()): string | undefined {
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
      const { sub, exp } = JSON.parse(Buffer.from(body, "base64url").toString()) as { sub: string; exp: number }
      if (nowMs > exp) return undefined
      return this.users.find((u) => u.id === sub)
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
  }
]
