import { TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { createRemoteJWKSet, errors as joseErrors, type JWTPayload, jwtVerify } from "jose"
import { type Authenticator, isRole } from "../domain/auth"
import { Unauthenticated, Unavailable } from "../domain/errors"
import { roleNames, type User } from "../domain/types"

// OpenID Connect authenticator: verifies an ID token (signature via the issuer's JWKS, issuer, audience = client id,
// expiry) and maps its claims to a platform user. Fail closed: any problem is Unauthenticated, never a default user.

const runsPlatform = (groups: ReadonlyArray<string>, installation: string | undefined) =>
  installation !== undefined && groups.includes(installation) ? { installation: true } : {}

/** Claims to user. Undefined means "not a user of this platform" (no tenant), which is a rejection. */
export type ClaimsToUser = (claims: JWTPayload) => User | undefined

const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined)
const decodeTenant = Schema.decodeUnknownOption(TenantIdSchema)

/**
 * Cloud mapping: the identity provider puts the tenant and roles in a `groups` claim as `<tenant>:<role>`
 * (for example `acme:approver`). Exactly one tenant per user; two tenants is ambiguous, so it is rejected. Whoever is in
 * the `installation` group too runs the platform; that group names no tenant, whatever it is called.
 */
export const groupsMapping = (userClaim = "email", installation?: string): ClaimsToUser => (claims) => {
  const id = str(claims[userClaim])
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === "string") : []
  const parsed = groups.filter((g) => g !== installation).flatMap((g) => {
    const i = g.lastIndexOf(":")
    return i > 0 ? [{ tenant: g.slice(0, i), role: g.slice(i + 1) }] : []
  })
  const tenants = new Set(parsed.map((p) => p.tenant))
  const tenant = tenants.size === 1 ? Option.getOrUndefined(decodeTenant([...tenants][0])) : undefined
  if (!id || !tenant) return undefined
  return {
    id,
    tenant,
    roles: parsed.map((p) => p.role).filter(isRole),
    displayName: str(claims.name) ?? id,
    ...runsPlatform(groups, installation)
  }
}

const Directory = Schema.Record(
  Schema.String,
  Schema.Struct({
    tenant: TenantIdSchema,
    roles: Schema.Array(Schema.Literals(roleNames)),
    /** Their other groups, as the `installation` one. */
    groups: Schema.optional(Schema.Array(Schema.String))
  })
)

/**
 * Local-dev mapping: Dex's static password database carries no groups, so tenant and roles come from a file keyed by
 * the user claim. It is a stand-in for the identity provider's groups, not for production.
 */
export const directoryMapping = (
  raw: unknown,
  userClaim = "email",
  installation?: string
): Effect.Effect<ClaimsToUser, Unavailable> =>
  Schema.decodeUnknownEffect(Directory)(raw).pipe(
    Effect.mapError((cause) => new Unavailable({ cause })),
    Effect.map((dir): ClaimsToUser => (claims) => {
      const id = str(claims[userClaim])
      const entry = id ? dir[id] : undefined
      return id && entry
        ? {
          id,
          tenant: entry.tenant,
          roles: [...entry.roles],
          displayName: str(claims.name) ?? id,
          ...runsPlatform(entry.groups ?? [], installation)
        }
        : undefined
    })
  )

export interface OidcOptions {
  issuer: string
  clientId: string
  jwksUri: string
  mapping: ClaimsToUser
}

/**
 * A bad token is the caller's problem (Unauthenticated, 401). Not being able to check it, because the identity
 * provider's keys could not be fetched or its key set is unusable, is ours (Unavailable, 5xx): otherwise an IdP
 * outage looks like every user typing a wrong password, and nobody is paged or even told.
 */
export const classifyVerifyFailure = (cause: unknown): Unauthenticated | Unavailable =>
  cause instanceof joseErrors.JOSEError && !(cause instanceof joseErrors.JWKSTimeout) &&
    !(cause instanceof joseErrors.JWKSInvalid)
    ? new Unauthenticated()
    : new Unavailable({ cause })

export class OidcAuthenticator implements Authenticator {
  private readonly keys
  constructor(private readonly o: OidcOptions) {
    this.keys = createRemoteJWKSet(new URL(o.jwksUri), { timeoutDuration: 5_000 })
  }

  authenticate(header: string | undefined): Effect.Effect<User, Unauthenticated | Unavailable> {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined
    if (!token) return Effect.fail(new Unauthenticated())
    return Effect.tryPromise({
      try: () =>
        jwtVerify(token, this.keys, {
          issuer: this.o.issuer,
          audience: this.o.clientId,
          algorithms: ["RS256", "ES256"]
        }),
      catch: classifyVerifyFailure
    }).pipe(
      // An outage must be visible: log it (no token content), and let the caller answer 5xx instead of 401.
      Effect.tapError((e) =>
        e._tag === "Unavailable"
          ? Effect.logError("OIDC verification unavailable (identity provider unreachable?)", e.cause)
          : Effect.void
      ),
      Effect.flatMap(({ payload }) => {
        const user = this.o.mapping(payload)
        return user ? Effect.succeed(user) : Effect.fail(new Unauthenticated())
      })
    )
  }
}

const Discovery = Schema.Struct({
  issuer: Schema.String,
  jwks_uri: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String
})
export type Discovery = typeof Discovery.Type

/** Reads the issuer's discovery document and checks that it names the same issuer (a mismatch means a wrong URL or a spoof). */
export const discover = (issuer: string): Effect.Effect<Discovery, Unavailable> =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal })
      if (!res.ok) throw new Error(`discovery failed: ${res.status}`)
      return res.json() as Promise<unknown>
    },
    catch: (cause) => new Unavailable({ cause })
  }).pipe(
    // A hung identity provider must not hang startup: abort the request and fail with Unavailable.
    Effect.timeout("5 seconds"),
    Effect.mapError((e) => e._tag === "Unavailable" ? e : new Unavailable({ cause: e })),
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(Discovery)(raw).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
    ),
    Effect.filterOrFail(
      (d) => d.issuer === issuer,
      () => new Unavailable({ cause: "issuer in the discovery document differs from the configured issuer" })
    )
  )
