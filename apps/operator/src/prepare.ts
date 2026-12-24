import { tenantNamespace } from "@agent-platform/arc-runtime/queues"
import { AccessError, keyIds, newKey, signCredential, writeWhole } from "@agent-platform/temporal-access"
import { Effect, Option, Schema } from "effect"
import { execFile } from "node:child_process"
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto"
import { mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

// What an installation on one machine needs and nobody should have to think up (docs/hosts.md). It is made once and kept in
// the operator's folder, and only what is missing, or ends within months, is made again: so this runs at every release.
//
//   keys/        the authority that signed Temporal's certificate, and the keys that sign credentials: for this folder only
//   base/        passwords, Temporal's certificate and the public keys: for Postgres and Temporal
//   platform/, tenants/<id>/     generated.env, the authority's certificate and secrets/temporal: for the API and a worker

const NAMESPACE = "agents-{tenant}"
const DAY = 86_400_000
/** A credential lives as long as the server's command allows, and is made again when two months of it are gone. */
const CREDENTIAL_DAYS = 366
const RENEW_BELOW_DAYS = 300
const CERTIFICATE_DAYS = 3650

const fault = (what: string) => (cause: unknown) =>
  new AccessError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` })
const refuse = (reason: string) => Effect.fail(new AccessError({ reason }))

/** A file's text, none when there is no such file. */
const textOf = (path: string) =>
  Effect.tryPromise({
    try: () =>
      readFile(path, "utf8").then(Option.some, (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return Option.none<string>()
        throw e
      }),
    catch: fault(`cannot read ${path}`)
  })

const Scopes = Schema.fromJsonString(Schema.Struct({ tenants: Schema.Record(Schema.String, Schema.Unknown) }))

/** The tenants of `platform/scopes.json`, each with its Temporal namespace. */
export const tenantsOf = (folder: string) =>
  Effect.gen(function*() {
    const text = yield* textOf(join(folder, "platform/scopes.json"))
    if (Option.isNone(text)) {
      return yield* refuse("no platform/scopes.json: it names the tenants (docs/config-scopes.md)")
    }
    const { tenants } = yield* Schema.decodeUnknownEffect(Scopes)(text.value).pipe(
      Effect.mapError(() => new AccessError({ reason: "platform/scopes.json has no \"tenants\"" }))
    )
    const names = Object.keys(tenants)
    if (names.length === 0) return yield* refuse("platform/scopes.json names no tenant")
    return yield* Effect.try({
      try: () => new Map(names.map((t) => [t, tenantNamespace(NAMESPACE, t)] as const)),
      catch: fault("platform/scopes.json")
    })
  })

const openssl = (args: readonly string[]) =>
  Effect.tryPromise({ try: () => promisify(execFile)("openssl", args), catch: fault("openssl") })

/** Whether a certificate is there with its key, was signed by the authority and has more than a year left. */
const isGood = (certificate: string, key: string, authority: string) =>
  Effect.gen(function*() {
    const [it, its, by] = yield* Effect.all([certificate, key, authority].map(textOf))
    return yield* Effect.try(() => {
      const known = new X509Certificate(Option.getOrThrow(it!))
      return known.validToDate.getTime() - Date.now() > 365 * DAY
        && known.checkPrivateKey(createPrivateKey(Option.getOrThrow(its!)))
        && known.verify(new X509Certificate(Option.getOrThrow(by!)).publicKey)
    }).pipe(Effect.orElseSucceed(() => false))
  })

/** The authority, and the certificate Temporal shows. Workers and the API know the server by the authority alone. */
const certificates = (folder: string) =>
  Effect.gen(function*() {
    const at = (path: string) => join(folder, path)
    const [authority, key] = [at("keys/authority.pem"), at("keys/authority.key")]
    const [server, serverKey] = [at("base/server.pem"), at("base/server.key")]
    const newOne = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days"]
    if (!(yield* isGood(authority, key, authority))) {
      yield* openssl([
        ...[...newOne, `${CERTIFICATE_DAYS}`, "-subj", "/CN=agent-platform Temporal authority"],
        ...["-keyout", key, "-out", authority]
      ])
    }
    if (!(yield* isGood(server, serverKey, authority))) {
      yield* openssl([
        ...[...newOne, `${CERTIFICATE_DAYS}`, "-subj", "/CN=temporal", "-CA", authority, "-CAkey", key],
        // Not an authority itself: a client may refuse a server that shows one.
        ...["-addext", "basicConstraints=critical,CA:FALSE", "-addext", "subjectAltName=DNS:temporal"],
        ...["-keyout", serverKey, "-out", server]
      ])
    }
    return yield* textOf(authority).pipe(Effect.map(Option.getOrElse(() => "")))
  })

const Claims = Schema.fromJsonString(Schema.Struct({ permissions: Schema.Array(Schema.String), exp: Schema.Number }))
const Header = Schema.fromJsonString(Schema.Struct({ kid: Schema.String }))

/** Until when a credential serves: undefined when it opens other namespaces, was signed by another key, or is none. */
const servesUntil = (token: string, permissions: readonly string[], kid: string | undefined) =>
  Effect.gen(function*() {
    const [header, claims] = token.split(".").map((part) => Buffer.from(part, "base64url").toString())
    const signed = yield* Schema.decodeUnknownEffect(Header)(header)
    const says = yield* Schema.decodeUnknownEffect(Claims)(claims)
    const same = says.permissions.length === permissions.length &&
      permissions.every((p) => says.permissions.includes(p))
    return same && signed.kid === kid ? says.exp * 1000 : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

const settingsOf = (values: Record<string, string>) =>
  "# Made by release.sh, which writes it again: put your own settings in settings.env, which goes before it.\n"
  + Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("")

/** Makes what is missing in an installation's folder. Says what there is to say to the operator. */
export const prepare = (folder: string) =>
  Effect.gen(function*() {
    const at = (path: string) => join(folder, path)
    const put = (path: string, content: string) =>
      Effect.flatMap(
        textOf(at(path)),
        (is) => Option.isSome(is) && is.value === content ? Effect.void : writeWhole(at(path), content, 0o600)
      )
    /** A random one, made once. */
    const password = (path: string) =>
      Effect.gen(function*() {
        const is = Option.getOrElse(yield* textOf(at(path)), () => "").trim()
        if (is !== "") return is
        const made = randomBytes(24).toString("hex")
        yield* writeWhole(at(path), made, 0o600)
        return made
      })
    /** One that was handed out in a settings file, or a new one. */
    const token = (path: string, name: string) =>
      Effect.map(
        textOf(at(path)),
        (text) =>
          new RegExp(`^${name}=(.+)$`, "m").exec(Option.getOrElse(text, () => ""))?.[1]
            ?? randomBytes(24).toString("hex")
      )

    const tenants = yield* tenantsOf(folder)
    yield* Effect.tryPromise({
      try: () => Promise.all(["keys", "base", "tenants"].map((d) => mkdir(at(d), { recursive: true, mode: 0o700 }))),
      catch: fault(`cannot write in ${folder}`)
    })
    // A folder that no tenant has is a misspelt name, or a tenant that was meant to be there.
    const folders = yield* Effect.tryPromise({
      try: async () => (await readdir(at("tenants"), { withFileTypes: true })).filter((d) => d.isDirectory()),
      catch: fault("cannot read tenants/")
    })
    const strays = folders.map((d) => d.name).filter((name) => !tenants.has(name))
    if (strays.length > 0) {
      return yield* refuse(`tenants/${strays.join(", tenants/")}: platform/scopes.json has no such tenant`)
    }

    const authority = yield* certificates(folder)
    if ((yield* keyIds(at("keys"))).length === 0) yield* newKey(at("keys"))
    const kid = (yield* keyIds(at("keys"))).at(-1)
    yield* put("base/jwks.json", Option.getOrElse(yield* textOf(at("keys/jwks.json")), () => ""))
    yield* password("base/postgres-password")
    yield* password("base/temporal-password")
    const database = yield* password("base/platform-password")

    const ends: number[] = []
    /** What opens the namespaces for one part of the platform. */
    const access = (part: string, subject: string, namespaces: readonly string[]) =>
      Effect.gen(function*() {
        const permissions = namespaces.map((n) => `${n}:write`)
        const file = `${part}/secrets/temporal`
        const is = Option.getOrElse(yield* textOf(at(file)), () => "").trim()
        const until = yield* servesUntil(is, permissions, kid)
        if (until !== undefined && until - Date.now() > RENEW_BELOW_DAYS * DAY) ends.push(until)
        else {
          const made = yield* signCredential(at("keys"), {
            subject,
            permissions,
            seconds: (CREDENTIAL_DAYS * DAY) / 1000
          })
          yield* put(file, `${made.token}\n`)
          ends.push(made.expires.getTime())
        }
        yield* put(`${part}/temporal-ca.pem`, authority)
      })
    const temporal = { TEMPORAL_ADDRESS: "temporal:7233", TEMPORAL_NAMESPACE: NAMESPACE }

    const ingest: string[] = []
    for (const [tenant, namespace] of tenants) {
      const part = `tenants/${tenant}`
      const own = yield* token(`${part}/generated.env`, "INGEST_TOKEN")
      ingest.push(`${tenant}=${own}`)
      yield* access(part, `worker-${tenant}`, [namespace])
      yield* put(
        `${part}/generated.env`,
        settingsOf({ CONTROL_API_URL: "http://api:8787", INGEST_TOKEN: own, ...temporal })
      )
    }
    yield* access("platform", "control-api", [...tenants.values()])
    yield* put(
      "platform/generated.env",
      settingsOf({
        DATABASE_URL: `postgres://platform:${database}@postgres:5432/platform`,
        INGEST_TOKENS: ingest.join(","),
        INSTALLER_TOKEN: yield* token("platform/generated.env", "INSTALLER_TOKEN"),
        ...temporal
      })
    )
    const end = new Date(Math.min(...ends)).toISOString().slice(0, 10)
    return `the credentials for Temporal end on ${end}: any release before that renews them`
  })
