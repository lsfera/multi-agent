// Browser side of OpenID Connect: authorization code flow with PKCE (public client, no secret).
// The ID token is the bearer token for the control API, which verifies it. Kept in sessionStorage like the dev token.

export interface OidcConfig {
  clientId: string
  authorizationEndpoint: string
  tokenEndpoint: string
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))
const redirectUri = () => `${location.origin}/callback`

export const isCallback = () => location.pathname === "/callback"

export async function startLogin(cfg: OidcConfig): Promise<void> {
  const verifier = random(48)
  const state = random()
  const nonce = random()
  sessionStorage.setItem("oidc", JSON.stringify({ verifier, state, nonce }))
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))
  const url = new URL(cfg.authorizationEndpoint)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: redirectUri(),
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256"
  }).toString()
  location.assign(url)
}

/** Finishes the flow on /callback: checks state, exchanges the code, checks the nonce, returns the ID token. */
export async function finishLogin(cfg: OidcConfig): Promise<string> {
  const saved = JSON.parse(sessionStorage.getItem("oidc") ?? "null") as {
    verifier: string
    state: string
    nonce: string
  } | null
  sessionStorage.removeItem("oidc")
  const params = new URL(location.href).searchParams
  history.replaceState(null, "", "/")
  if (!saved || params.get("state") !== saved.state) throw new Error("sign-in state mismatch")
  const code = params.get("code")
  if (!code) throw new Error(params.get("error_description") ?? params.get("error") ?? "sign-in failed")
  const res = await fetch(cfg.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(),
      client_id: cfg.clientId,
      code_verifier: saved.verifier
    })
  })
  if (!res.ok) throw new Error("token exchange failed")
  const { id_token } = (await res.json()) as { id_token?: string }
  if (!id_token) throw new Error("no ID token returned")
  const payload = JSON.parse(atob(id_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { nonce?: string }
  if (payload.nonce !== saved.nonce) throw new Error("sign-in nonce mismatch") // signature is verified by the API on every call
  return id_token
}
