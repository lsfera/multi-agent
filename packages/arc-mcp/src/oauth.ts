import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import { Effect, Redacted, Schema } from "effect"
import { createHmac } from "node:crypto"

// Bearer tokens for a server that wants OIDC: the client credentials grant, renewed before it runs out. Plain promises,
// because the MCP SDK asks for a token before every request. Errors carry a status, never text from the issuer.

/** Below the 4 seconds a tool call gets, so a slow issuer fails the request and not the whole activity. */
const TIMEOUT_MS = 3000

const Discovery = Schema.decodeUnknownSync(Schema.Struct({ issuer: Schema.String, token_endpoint: Schema.String }))
const Token = Schema.decodeUnknownSync(Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.optional(Schema.Number)
}))

export interface ClientCredentials {
  readonly issuer: string
  readonly clientId: string
  readonly clientSecret: string
  readonly fetch?: typeof fetch
  readonly now?: () => number
}

/**
 * The secret of a client, made from one of its tenant's. The worker, the installer and the issuer of a machine are each
 * given that one, so they agree on the secret of every client and nobody has to make, hand out or keep them.
 */
export const clientSecretFrom = (tenants: string, clientId: string) =>
  createHmac("sha256", tenants).update(clientId).digest("hex")

/** Who asks for tokens, for a connection that wants them. */
export const clientOf = (
  secrets: SecretStore,
  { issuer, clientId, clientSecret, made }: {
    readonly issuer: string
    readonly clientId: string
    /** The name of a secret. */
    readonly clientSecret: string
    readonly made?: true | undefined
  }
) =>
  requireSecret(secrets, clientSecret).pipe(
    Effect.map(Redacted.value),
    Effect.map((value): ClientCredentials => ({
      issuer,
      clientId,
      clientSecret: made ? clientSecretFrom(value, clientId) : value
    }))
  )

/** The shape of the MCP SDK's `AuthProvider`. */
export const clientCredentials = (o: ClientCredentials) => {
  const now = o.now ?? Date.now
  let cached: { token: string; until: number } | undefined
  let pending: Promise<string> | undefined
  let endpoint: string | undefined

  const json = async (url: string, init: RequestInit) => {
    // A redirect could carry the client secret elsewhere.
    const res = await (o.fetch ?? fetch)(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) throw new Error(`token issuer returned ${res.status}`)
    return await res.json() as unknown
  }

  const discover = async () => {
    const found = Discovery(await json(`${o.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {}))
    if (found.issuer !== o.issuer) throw new Error("the token issuer names itself differently")
    return found.token_endpoint
  }

  const renew = async () => {
    endpoint ??= await discover()
    const basic = `${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`
    const asked = now()
    const got = Token(
      await json(endpoint, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from(basic).toString("base64")}` },
        body: new URLSearchParams({ grant_type: "client_credentials", scope: "openid" })
      })
    )
    // Renewed a little early, so a token does not run out on the way. Without a lifetime it is not kept.
    const lifetime = (got.expires_in ?? 0) * 1000
    cached = { token: got.access_token, until: asked + lifetime - Math.min(60_000, lifetime / 10) }
    return got.access_token
  }

  return {
    token: () => {
      if (cached && now() < cached.until) return Promise.resolve(cached.token)
      pending ??= renew().finally(() => pending = undefined)
      return pending
    },
    // The server refused it: the SDK retries once, with a new one.
    onUnauthorized: async () => {
      cached = undefined
    }
  }
}
