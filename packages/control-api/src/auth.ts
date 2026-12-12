import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect } from "effect";
import { Unauthenticated, type Unavailable } from "./errors";
import type { User } from "./types";

// Authentication port. The dev authenticator (below) and the OIDC one (oidc.ts: Dex locally, the cloud
// identity provider in the cloud) implement it. Verification may do I/O (key fetch), hence an Effect.
export interface Authenticator {
  authenticate(authorizationHeader: string | undefined): Effect.Effect<User, Unauthenticated | Unavailable>;
}

export interface DevUser extends User { password?: never }

/** Dev only: HMAC-signed bearer tokens for a fixed set of demo users. NOT for production. */
export class DevAuthenticator implements Authenticator {
  constructor(private readonly secret: string, private readonly users: User[]) {}

  listUsers(): User[] { return this.users; }

  issue(userId: string, ttlMs = 8 * 3600_000): string | undefined {
    const user = this.users.find((u) => u.id === userId);
    if (!user) return undefined;
    const body = Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() + ttlMs })).toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  authenticate(header: string | undefined): Effect.Effect<User, Unauthenticated> {
    const user = this.verify(header);
    return user ? Effect.succeed(user) : Effect.fail(new Unauthenticated());
  }

  private verify(header: string | undefined): User | undefined {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return undefined;
    const [body, sig] = token.split(".");
    if (!body || !sig) return undefined;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    try {
      const { sub, exp } = JSON.parse(Buffer.from(body, "base64url").toString()) as { sub: string; exp: number };
      if (Date.now() > exp) return undefined;
      return this.users.find((u) => u.id === sub);
    } catch { return undefined; }
  }

  private sign(body: string) { return createHmac("sha256", this.secret).update(body).digest("base64url"); }
}

export const demoUsers: User[] = [
  { id: "alice", tenant: "acme", roles: ["approver"], displayName: "Alice (approver)" },
  { id: "bob", tenant: "acme", roles: ["operator"], displayName: "Bob (operator)" },
  { id: "carol", tenant: "acme", roles: ["tenant_admin"], displayName: "Carol (tenant admin)" },
  { id: "dave", tenant: "acme", roles: ["approver", "operator"], displayName: "Dave (approver and operator, also a requester)" },
  { id: "zed", tenant: "globex", roles: ["approver", "operator", "tenant_admin"], displayName: "Zed (other tenant)" },
];
