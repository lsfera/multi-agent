import { tenantNamespace } from "@agent-platform/arc-runtime/queues"
import { AccessError, keyIds, newKey, signCredential, writeWhole } from "@agent-platform/temporal-access"
import { Effect, Option, Schema } from "effect"
import { execFile } from "node:child_process"
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto"
import { mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

// What an installation with its own Postgres and Temporal needs and nobody should have to think up (docs/hosts.md). It is made
// once and kept in the operator's folder, and only what is missing, or ends within months, is made again: so this runs at
// every release.
//
//   keys/        the authorities that signed the certificates, and the keys that sign credentials: for this folder only
//   base/        passwords, Temporal's certificate and the public keys: for Postgres and Temporal. With several control
//                hosts also the certificate by which these know each other
//   platform/, tenants/<id>/     generated.env, the authority's certificate and secrets/temporal: for the API and a worker;
//                and a tenant's secrets/installer, for its tool servers

const NAMESPACE = "agents-{tenant}"
const DAY = 86_400_000
/** A credential lives as long as the server's command allows, and is made again when two months of it are gone. */
const CREDENTIAL_DAYS = 366
const RENEW_BELOW_DAYS = 300
const CERTIFICATE_DAYS = 3650
/** The hosts' authority is never made again by itself: a host with a new one could not talk to those that have the old. */
const HOSTS_AUTHORITY_DAYS = 3 * CERTIFICATE_DAYS

/**
 * What a host's certificate is for besides its address: its copy of Postgres, as the API, Temporal and Patroni each call
 * it, and its Temporal, as the others do.
 */
const HOST_NAMES = ["postgres", "balancer", "localhost", "temporal-node"]

/** Several control hosts with a copy of Postgres and of Temporal each. Without it, one machine that runs everything. */
export interface Clusters {
  /** The control hosts' addresses: IP addresses, as they are in `HOST_ADDRESS`. */
  readonly hosts: readonly string[]
  /** The one address they share, where the workers find the API and Temporal. */
  readonly shared: string
}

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

const Scopes = Schema.fromJsonString(
  Schema.Struct({ tenants: Schema.Record(Schema.String, Schema.Struct({ pool: Schema.optional(Schema.Unknown) })) })
)
/** The pool of a tenant that names none, and what a pool may be called: as the API has it (control-api, `scopes.ts`). */
const COMMON_POOL = "shared"
const isPool = Schema.is(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)))

/** A tenant's Temporal namespace, whether or not it is in `scopes.json`. */
export const namespaceOf = (tenant: string) =>
  Effect.try({ try: () => tenantNamespace(NAMESPACE, tenant), catch: fault("Temporal") })

/** The tenants of `platform/scopes.json`, as it has them. */
const scopesOf = (folder: string) =>
  Effect.gen(function*() {
    const text = yield* textOf(join(folder, "platform/scopes.json"))
    if (Option.isNone(text)) {
      return yield* refuse("no platform/scopes.json: it names the tenants (docs/config-scopes.md)")
    }
    const { tenants } = yield* Schema.decodeUnknownEffect(Scopes)(text.value).pipe(
      Effect.mapError(() => new AccessError({ reason: "platform/scopes.json has no \"tenants\"" }))
    )
    if (Object.keys(tenants).length === 0) return yield* refuse("platform/scopes.json names no tenant")
    return tenants
  })

/** The tenants of `platform/scopes.json`, each with its Temporal namespace. */
export const tenantsOf = (folder: string) =>
  Effect.flatMap(scopesOf(folder), (tenants) =>
    Effect.try({
      try: () => new Map(Object.keys(tenants).map((t) => [t, tenantNamespace(NAMESPACE, t)] as const)),
      catch: fault("platform/scopes.json")
    }))

/** The same tenants, each with the pool of worker machines that it names. */
export const poolsOf = (folder: string) =>
  Effect.gen(function*() {
    const pools = new Map<string, string>()
    for (const [tenant, { pool = COMMON_POOL }] of Object.entries(yield* scopesOf(folder))) {
      if (!isPool(pool)) {
        return yield* refuse(`platform/scopes.json: the pool of ${tenant} is no name (small letters, digits, dashes)`)
      }
      pools.set(tenant, pool)
    }
    return pools
  })

const openssl = (args: readonly string[]) =>
  Effect.tryPromise({ try: () => promisify(execFile)("openssl", args), catch: fault("openssl") })

/** Whether a certificate is there with its key, was signed by the authority, has more than a year left and is for these. */
const isGood = (certificate: string, key: string, authority: string, addresses?: readonly string[]) =>
  Effect.gen(function*() {
    const [it, its, by] = yield* Effect.all([certificate, key, authority].map(textOf))
    return yield* Effect.try(() => {
      const known = new X509Certificate(Option.getOrThrow(it!))
      return known.validToDate.getTime() - Date.now() > 365 * DAY
        && known.checkPrivateKey(createPrivateKey(Option.getOrThrow(its!)))
        && known.verify(new X509Certificate(Option.getOrThrow(by!)).publicKey)
        && (addresses === undefined
          || (addresses.every((a) => known.checkIP(a) !== undefined)
            && HOST_NAMES.every((n) => known.checkHost(n) !== undefined)))
    }).pipe(Effect.orElseSucceed(() => false))
  })

const newCertificate = (
  subject: string,
  days: number,
  files: { certificate: string; key: string },
  more: string[] = []
) =>
  openssl([
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", `${days}`],
    ...["-subj", `/CN=${subject}`, "-keyout", files.key, "-out", files.certificate, ...more]
  ])

/** Some clients refuse an authority that does not say what its key is for: Python's, and so Patroni. */
const ITS_USE = ["-addext", "keyUsage=critical,keyCertSign,cRLSign"]

/** What a certificate signed by an authority says besides its subject. */
const signedBy = (authority: string, key: string, names: readonly string[]) => [
  ...["-CA", authority, "-CAkey", key],
  // Not an authority itself: a client may refuse a server that shows one.
  ...["-addext", "basicConstraints=critical,CA:FALSE", "-addext", `subjectAltName=${names.join(",")}`]
]

/** The authority, and the certificate Temporal shows. Workers and the API know the server by the authority alone. */
const certificates = (folder: string) =>
  Effect.gen(function*() {
    const at = (path: string) => join(folder, path)
    const [authority, key] = [at("keys/authority.pem"), at("keys/authority.key")]
    const [server, serverKey] = [at("base/server.pem"), at("base/server.key")]
    if (!(yield* isGood(authority, key, authority))) {
      yield* newCertificate(
        "agent-platform Temporal authority",
        CERTIFICATE_DAYS,
        { certificate: authority, key },
        ITS_USE
      )
    }
    if (!(yield* isGood(server, serverKey, authority))) {
      const names = signedBy(authority, key, ["DNS:temporal"])
      yield* newCertificate("temporal", CERTIFICATE_DAYS, { certificate: server, key: serverKey }, names)
    }
    return yield* textOf(authority).pipe(Effect.map(Option.getOrElse(() => "")))
  })

/**
 * The certificate by which the control hosts know each other, one for all of them, and its authority: another than
 * Temporal's, as whoever has one signed by this may say which copy of Postgres writes. Gives the authority's.
 */
const hostsCertificate = (folder: string, hosts: readonly string[]) =>
  Effect.gen(function*() {
    const at = (path: string) => join(folder, path)
    const [authority, key] = [at("keys/nodes.pem"), at("keys/nodes.key")]
    const [node, nodeKey] = [at("base/node.pem"), at("base/node.key")]
    if (!(yield* isGood(authority, key, authority))) {
      if (Option.isSome(yield* textOf(authority))) {
        return yield* refuse(
          "keys/nodes.pem has less than a year left, or its key is not beside it. The hosts could not talk to each other "
            + "with another: docs/hosts.md, \"If the folder gets into the wrong hands\", says how all of them get one"
        )
      }
      yield* newCertificate(
        "agent-platform hosts authority",
        HOSTS_AUTHORITY_DAYS,
        { certificate: authority, key },
        ITS_USE
      )
    }
    if (!(yield* isGood(node, nodeKey, authority, hosts))) {
      const names = [
        ...HOST_NAMES.map((n) => `DNS:${n}`),
        ...["127.0.0.1", ...hosts].map((h) => `IP:${h}`)
      ]
      yield* newCertificate(
        "node",
        CERTIFICATE_DAYS,
        { certificate: node, key: nodeKey },
        signedBy(authority, key, names)
      )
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
export const prepare = (folder: string, clusters?: Clusters) =>
  Effect.gen(function*() {
    const at = (path: string) => join(folder, path)
    const put = (path: string, content: string) =>
      Effect.flatMap(
        textOf(at(path)),
        (is) => Option.isSome(is) && is.value === content ? Effect.void : writeWhole(at(path), content, 0o600)
      )
    /** A random one, made once, or `anew`. */
    const password = (path: string, anew = false) =>
      Effect.gen(function*() {
        const is = Option.getOrElse(yield* textOf(at(path)), () => "").trim()
        if (is !== "" && !anew) return is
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

    // First, as it may refuse.
    const hostsAuthority = clusters && (yield* hostsCertificate(folder, clusters.hosts))
    const authority = yield* certificates(folder)
    if ((yield* keyIds(at("keys"))).length === 0) yield* newKey(at("keys"))
    const kid = (yield* keyIds(at("keys"))).at(-1)
    yield* put("base/jwks.json", Option.getOrElse(yield* textOf(at("keys/jwks.json")), () => ""))
    yield* password("base/postgres-password")
    yield* password("base/temporal-password")
    const database = yield* password("base/platform-password")
    if (hostsAuthority !== undefined) {
      yield* password("base/copies-password")
      yield* put("base/nodes.pem", hostsAuthority)
      yield* put("platform/postgres-ca.pem", hostsAuthority)
    }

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
    const installers: string[] = []
    for (const [tenant, namespace] of tenants) {
      const part = `tenants/${tenant}`
      // Who deletes generated.env wants every credential of the tenant's made again.
      const anew = Option.isNone(yield* textOf(at(`${part}/generated.env`)))
      const own = yield* token(`${part}/generated.env`, "INGEST_TOKEN")
      ingest.push(`${tenant}=${own}`)
      yield* access(part, `worker-${tenant}`, [namespace])
      installers.push(`${tenant}=${yield* password(`${part}/secrets/installer`, anew)}`)
      yield* put(
        `${part}/generated.env`,
        settingsOf({
          CONTROL_API_URL: clusters ? `http://${clusters.shared}:8081` : "http://api:8787",
          INGEST_TOKEN: own,
          ...temporal
        })
      )
    }
    yield* access("platform", "control-api", [...tenants.values()])
    yield* put(
      "platform/generated.env",
      settingsOf({
        // The copy that writes may be on another host, so what is said to it goes over TLS.
        DATABASE_URL: `postgres://platform:${database}@postgres:5432/platform${
          clusters ? "?sslmode=verify-full&sslrootcert=/settings/postgres-ca.pem" : ""
        }`,
        INGEST_TOKENS: ingest.join(","),
        INSTALLER_TOKENS: installers.join(","),
        ...temporal
      })
    )
    const end = new Date(Math.min(...ends)).toISOString().slice(0, 10)
    return `the credentials for Temporal end on ${end}: any release before that renews them`
  })
