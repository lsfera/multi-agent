import { Data, Effect, Schema } from "effect"
import { createHash, createPrivateKey, generateKeyPairSync, sign as signBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

// The keys an operator signs credentials for Temporal with, in a folder: `jwks.json`, the public ones, which the server
// reads (deploy/temporal/server.yaml), and `<id>.pem`, the private ones, which nobody else needs. The last of the set
// signs; the others are there so that what they signed goes on working while it is replaced.

export class AccessError extends Data.TaggedError("AccessError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const PublicKey = Schema.Struct({
  kid: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/)), // names a file
  kty: Schema.Literal("RSA"),
  n: Schema.String,
  e: Schema.String,
  use: Schema.Literal("sig"),
  alg: Schema.Literal("RS256")
})
const KeySet = Schema.Struct({ keys: Schema.Array(PublicKey) })
type KeySet = typeof KeySet.Type

const failed = (what: string) => (cause: unknown) =>
  new AccessError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` })

/** Whole or not at all: whoever reads the file at that moment (the server, a worker) must not see half of it. */
export const writeWhole = (path: string, content: string, mode: number) =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true })
      const next = `${path}.${process.pid}.tmp`
      await writeFile(next, content, { mode, flag: "wx" })
      await rename(next, path).catch(async (e) => {
        await rm(next, { force: true })
        throw e
      })
    },
    catch: failed(`cannot write ${path}`)
  })

const setPath = (folder: string) => join(folder, "jwks.json")
const keyPath = (folder: string, id: string) => join(folder, `${id}.pem`)

/** The ids of the keys, oldest first. None when there is no folder yet; a set that cannot be read is a fault. */
const readSet = (folder: string): Effect.Effect<KeySet, AccessError> =>
  Effect.tryPromise({
    try: () =>
      readFile(setPath(folder), "utf8").catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return `{"keys":[]}`
        throw e
      }),
    catch: failed(`cannot read ${setPath(folder)}`)
  }).pipe(
    Effect.flatMap((text) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(KeySet))(text).pipe(
        Effect.mapError(() => new AccessError({ reason: `${setPath(folder)} is not a set of keys made here` }))
      )
    )
  )
export const keyIds = (folder: string) => Effect.map(readSet(folder), (set) => set.keys.map((k) => k.kid))

const writeSet = (folder: string, set: KeySet) =>
  writeWhole(setPath(folder), `${JSON.stringify(set, undefined, 2)}\n`, 0o644)

/**
 * A key's id: its own fingerprint (RFC 7638), so that an id is never used for two keys. It is typed in a command and
 * names a file, so it does not begin with "-", which would make an option of it.
 */
export const keyIdOf = (n: string, e: string) =>
  createHash("sha256").update(JSON.stringify({ e, kty: "RSA", n })).digest("base64url").replace(/^-+/, "").slice(0, 16)

/** A new key at the end of the set: the server takes what the older ones signed too, until they are retired. */
export const newKey = (folder: string) =>
  Effect.gen(function*() {
    const set = yield* readSet(folder)
    const { publicKey, privateKey } = yield* Effect.sync(() => generateKeyPairSync("rsa", { modulusLength: 3072 }))
    const { n = "", e = "" } = publicKey.export({ format: "jwk" })
    const kid = keyIdOf(n, e)
    yield* writeWhole(keyPath(folder, kid), privateKey.export({ type: "pkcs8", format: "pem" }) as string, 0o600)
    yield* writeSet(folder, { keys: [...set.keys, { kid, kty: "RSA", n, e, use: "sig", alg: "RS256" }] })
    return kid
  })

/** Takes a key out of the set: once the server has read it again, everything the key signed is refused. */
export const retireKey = (folder: string, id: string) =>
  Effect.gen(function*() {
    const { keys } = yield* readSet(folder)
    if (!keys.some((k) => k.kid === id)) {
      return yield* Effect.fail(new AccessError({ reason: `no key ${id} in ${folder}` }))
    }
    // The signing one is replaced first, or there would be nothing to give the workers in its place.
    if (keys.at(-1)?.kid === id) {
      return yield* Effect.fail(
        new AccessError({
          reason: `${id} is the key that signs: make a new one, renew every credential, then retire it`
        })
      )
    }
    yield* writeSet(folder, { keys: keys.filter((k) => k.kid !== id) })
    yield* Effect.tryPromise({
      try: () => rm(keyPath(folder, id), { force: true }),
      catch: failed(`cannot remove the private key of ${id}`)
    })
  })

export interface Credential {
  /** Whose it is, for the server's log. */
  readonly subject: string
  /** `<namespace>:<role>`, as the server's authorizer reads them. */
  readonly permissions: readonly string[]
  readonly seconds: number
}

/** A credential signed with the newest key. */
export const signCredential = (folder: string, c: Credential) =>
  Effect.gen(function*() {
    const kid = (yield* keyIds(folder)).at(-1)
    if (kid === undefined) {
      return yield* Effect.fail(new AccessError({ reason: `no signing key in ${folder}: make one with "key new"` }))
    }
    const key = yield* Effect.tryPromise({
      try: async () => createPrivateKey(await readFile(keyPath(folder, kid))),
      catch: failed(`cannot read the private key ${kid}`)
    })
    const now = Math.floor(Date.now() / 1000)
    const expires = now + c.seconds
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const claims = { sub: c.subject, permissions: c.permissions, iat: now, exp: expires }
    const unsigned = `${part({ alg: "RS256", kid, typ: "JWT" })}.${part(claims)}`
    const signature = signBytes("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")
    return { token: `${unsigned}.${signature}`, expires: new Date(expires * 1000) }
  })
