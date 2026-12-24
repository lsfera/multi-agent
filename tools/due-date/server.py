"""Puts the functions of tool.py on the network, for this platform only. Nothing here is about the tool: leave it as it is.

Every call needs a token of the platform's issuer that names this installation. The installer sets MCP_OIDC_ISSUER and
MCP_OIDC_AUDIENCE; without them nothing starts, so an open server is never the result of a missing setting.
"""

import json
import os
import urllib.request

import anyio.to_thread
import jwt
from mcp.server import MCPServer
from mcp.server.auth.provider import AccessToken
from mcp.server.auth.settings import AuthSettings

from tool import TOOLS

ISSUER = os.environ["MCP_OIDC_ISSUER"]
AUDIENCE = os.environ["MCP_OIDC_AUDIENCE"]
PORT = 8000


class Tokens:
    """Takes a token when its signature, issuer, audience and expiry are right. Anything else is no token at all."""

    def __init__(self) -> None:
        self.keys: jwt.PyJWKClient | None = None

    def read(self, token: str) -> AccessToken | None:
        try:
            if self.keys is None:
                with urllib.request.urlopen(f"{ISSUER.rstrip('/')}/.well-known/openid-configuration", timeout=2) as r:
                    self.keys = jwt.PyJWKClient(json.load(r)["jwks_uri"], timeout=2)
            claims = jwt.decode(
                token,
                self.keys.get_signing_key_from_jwt(token).key,
                algorithms=["RS256", "ES256"],
                issuer=ISSUER,
                audience=AUDIENCE,
                options={"require": ["exp", "iss", "aud"]},
            )
        except Exception as e:
            # The kind of failure only: a token does not belong in a log.
            print(f"refused a token: {type(e).__name__}", flush=True)
            return None
        return AccessToken(token=token, client_id=str(claims.get("sub", "")), scopes=[], expires_at=claims["exp"])

    async def verify_token(self, token: str) -> AccessToken | None:
        return await anyio.to_thread.run_sync(self.read, token)


with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "entry.json")) as f:
    entry = json.load(f)

server = MCPServer(
    entry["id"],
    version=entry["version"],
    token_verifier=Tokens(),
    auth=AuthSettings(issuer_url=ISSUER, resource_server_url=f"http://{AUDIENCE}:{PORT}/mcp", required_scopes=[]),
)
for function in TOOLS:
    server.add_tool(function)

# No session is kept: every call stands alone, so a restart loses nothing.
server.run("streamable-http", host="0.0.0.0", port=PORT, stateless_http=True, json_response=True)
