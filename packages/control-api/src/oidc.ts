import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { Effect, Schema } from "effect";
import type { Authenticator } from "./auth";
import { Unauthenticated, Unavailable } from "./errors";
import type { Role, User } from "./types";

// OpenID Connect authenticator: verifies an ID token (signature via the issuer's JWKS, issuer, audience = client id,
// expiry) and maps its claims to a platform user. Fail closed: any problem is Unauthenticated, never a default user.

const roles: readonly Role[] = ["approver", "operator", "tenant_admin"];
const isRole = (r: string): r is Role => (roles as readonly string[]).includes(r);

/** Claims to user. Undefined means "not a user of this platform" (no tenant), which is a rejection. */
export type ClaimsToUser = (claims: JWTPayload) => User | undefined;

const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);

/**
 * Cloud mapping: the identity provider puts the tenant and roles in a `groups` claim as `<tenant>:<role>`
 * (for example `acme:approver`). Exactly one tenant per user; two tenants is ambiguous, so it is rejected.
 */
export const groupsMapping = (userClaim = "email"): ClaimsToUser => (claims) => {
  const id = str(claims[userClaim]);
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === "string") : [];
  const parsed = groups.flatMap((g) => {
    const i = g.lastIndexOf(":");
    return i > 0 ? [{ tenant: g.slice(0, i), role: g.slice(i + 1) }] : [];
  });
  const tenants = new Set(parsed.map((p) => p.tenant));
  const tenant = tenants.size === 1 ? [...tenants][0] : undefined;
  if (!id || !tenant) return undefined;
  return { id, tenant, roles: parsed.map((p) => p.role).filter(isRole), displayName: str(claims.name) ?? id };
};

const Directory = Schema.Record(Schema.String, Schema.Struct({
  tenant: Schema.String,
  roles: Schema.Array(Schema.Literals(roles)),
}));

/**
 * Local-dev mapping: Dex's static password database carries no groups, so tenant and roles come from a file keyed by
 * the user claim. It is a stand-in for the identity provider's groups, not for production.
 */
export const directoryMapping = (raw: unknown, userClaim = "email"): Effect.Effect<ClaimsToUser, Unavailable> =>
  Schema.decodeUnknownEffect(Directory)(raw).pipe(
    Effect.mapError((cause) => new Unavailable({ cause })),
    Effect.map((dir): ClaimsToUser => (claims) => {
      const id = str(claims[userClaim]);
      const entry = id ? dir[id] : undefined;
      return id && entry ? { id, tenant: entry.tenant, roles: [...entry.roles], displayName: str(claims.name) ?? id } : undefined;
    }),
  );

export interface OidcOptions {
  issuer: string;
  clientId: string;
  jwksUri: string;
  mapping: ClaimsToUser;
}

export class OidcAuthenticator implements Authenticator {
  private readonly keys;
  constructor(private readonly o: OidcOptions) {
    this.keys = createRemoteJWKSet(new URL(o.jwksUri));
  }

  authenticate(header: string | undefined): Effect.Effect<User, Unauthenticated> {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return Effect.fail(new Unauthenticated());
    return Effect.tryPromise({
      try: () => jwtVerify(token, this.keys, { issuer: this.o.issuer, audience: this.o.clientId, algorithms: ["RS256", "ES256"] }),
      catch: () => new Unauthenticated(),
    }).pipe(
      Effect.flatMap(({ payload }) => {
        const user = this.o.mapping(payload);
        return user ? Effect.succeed(user) : Effect.fail(new Unauthenticated());
      }),
    );
  }
}

const Discovery = Schema.Struct({ issuer: Schema.String, jwks_uri: Schema.String, authorization_endpoint: Schema.String, token_endpoint: Schema.String });
export type Discovery = typeof Discovery.Type;

/** Reads the issuer's discovery document and checks that it names the same issuer (a mismatch means a wrong URL or a spoof). */
export const discover = (issuer: string): Effect.Effect<Discovery, Unavailable> =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
      if (!res.ok) throw new Error(`discovery failed: ${res.status}`);
      return res.json() as Promise<unknown>;
    },
    catch: (cause) => new Unavailable({ cause }),
  }).pipe(
    Effect.flatMap((raw) => Schema.decodeUnknownEffect(Discovery)(raw).pipe(Effect.mapError((cause) => new Unavailable({ cause })))),
    Effect.filterOrFail((d) => d.issuer === issuer, () => new Unavailable({ cause: "issuer in the discovery document differs from the configured issuer" })),
  );
