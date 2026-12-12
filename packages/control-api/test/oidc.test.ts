import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OidcAuthenticator, createApp, directoryMapping, groupsMapping, MemoryStore, RecordingController, seedDemo } from "../src/index";

const issuer = "http://idp.test";
const clientId = "console";
let server: Server;
let jwksUri: string;
let key: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  otherKey = (await generateKeyPair("RS256")).privateKey;
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  server = createServer((_, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  jwksUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/keys`;
});
afterAll(() => { server.close(); });

const sign = (claims: Record<string, unknown>, o: { iss?: string; aud?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(o.iss ?? issuer).setAudience(o.aud ?? clientId)
    .setSubject("sub-1").setIssuedAt().setExpirationTime(o.exp ?? "5m").sign(o.key ?? key);

const authn = (mapping = groupsMapping("email")) => new OidcAuthenticator({ issuer, clientId, jwksUri, mapping });
const check = (a: OidcAuthenticator, token: string) => Effect.runPromise(Effect.result(a.authenticate(`Bearer ${token}`)));
const alice = { email: "alice@acme.test", name: "Alice", groups: ["acme:approver", "acme:operator", "acme:bogus"] };

describe("OIDC authenticator", () => {
  it("accepts a valid token and maps groups to tenant and known roles", async () => {
    const r = await check(authn(), await sign(alice));
    expect(r._tag).toBe("Success");
    if (r._tag === "Success") expect(r.success).toEqual({ id: "alice@acme.test", tenant: "acme", roles: ["approver", "operator"], displayName: "Alice" });
  });

  it.each([
    ["wrong audience", () => sign(alice, { aud: "other" })],
    ["wrong issuer", () => sign(alice, { iss: "http://evil.test" })],
    ["expired", () => sign(alice, { exp: "-1m" })],
    ["signed by another key", () => sign(alice, { key: otherKey })],
    ["no tenant group", () => sign({ ...alice, groups: [] })],
    ["two tenants", () => sign({ ...alice, groups: ["acme:approver", "globex:approver"] })],
    ["no user claim", () => sign({ groups: ["acme:approver"] })],
  ])("rejects: %s", async (_, token) => {
    expect((await check(authn(), await token()))._tag).toBe("Failure");
  });

  it("rejects missing and malformed headers", async () => {
    const a = authn();
    expect((await Effect.runPromise(Effect.result(a.authenticate(undefined))))._tag).toBe("Failure");
    expect((await check(a, "not-a-jwt"))._tag).toBe("Failure");
  });

  it("directory mapping admits only listed users and validates the file", async () => {
    const mapping = await Effect.runPromise(directoryMapping({ "alice@acme.test": { tenant: "acme", roles: ["approver"] } }));
    const a = authn(mapping);
    expect((await check(a, await sign(alice)))._tag).toBe("Success");
    expect((await check(a, await sign({ ...alice, email: "mallory@acme.test" })))._tag).toBe("Failure");
    expect((await Effect.runPromise(Effect.result(directoryMapping({ x: { tenant: "acme", roles: ["root"] } }))))._tag).toBe("Failure");
  });

  it("protects the API end to end: valid token reaches /api/me, a forged one gets 401", async () => {
    const store = new MemoryStore();
    seedDemo(store);
    const app = createApp({ store, auth: authn(), controller: new RecordingController() });
    const ok = await app.request("/api/approvals?status=pending", { headers: { authorization: `Bearer ${await sign({ ...alice, email: "alice" })}` } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).length).toBe(1);
    expect((await app.request("/api/runs", { headers: { authorization: `Bearer ${await sign(alice, { key: otherKey })}` } })).status).toBe(401);
    expect(await (await app.request("/auth/config")).json()).toEqual({ mode: "dev" });
    expect((await app.request("/auth/dev-login", { method: "POST", body: "{}" })).status).toBe(404);
    await app.dispose();
  });
});
