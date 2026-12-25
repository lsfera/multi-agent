import { clientOf, connectionFor, entryIds, loadEntry } from "@agent-platform/arc-mcp"
import { Effect } from "effect"
import type { Account } from "./daemon"

// The settings of the token issuer that a worker machine has (Dex): a server that asks for a token takes one from there
// only (docs/mcp.md, "Authentication"). It has a client for each of the machine's tenants and each such server of the
// catalog, granted or not, so that a grant needs nothing here. It is asked by programs only, so it knows no person.

export const issuerConfig = ({ accounts, issuer, root }: {
  readonly accounts: readonly Account[]
  /** The address it is known by, MCP_OIDC_ISSUER. It listens on that one's port. */
  readonly issuer: string
  readonly root: string
}) =>
  Effect.gen(function*() {
    const clients: Array<{ id: string; name: string; secret: string }> = []
    for (const id of yield* entryIds(root)) {
      const loaded = yield* loadEntry(root, id)
      if (loaded.kind !== "installed" || !loaded.entry.auth) continue
      for (const { secrets, tenant } of accounts) {
        const connection = yield* connectionFor(loaded, tenant ?? "")
        if (!connection.oauth) continue
        const { clientId, clientSecret } = yield* clientOf(secrets, connection.oauth)
        clients.push({ id: clientId, name: clientId, secret: clientSecret })
      }
    }
    return {
      issuer,
      storage: { type: "memory" },
      web: { http: `0.0.0.0:${new URL(issuer).port}` },
      oauth2: { grantTypes: ["client_credentials"] },
      enablePasswordDB: true, // Dex does not start without a way for people to sign in; there are no people here
      expiry: { idTokens: "15m" }, // also how long an access token serves
      staticClients: clients
    }
  })
