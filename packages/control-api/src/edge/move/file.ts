import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from "age-encryption"
import { once } from "node:events"
import { createReadStream, createWriteStream } from "node:fs"
import { rename } from "node:fs/promises"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream } from "node:stream/web"
import { createGunzip, createGzip } from "node:zlib"

// A tenant's data as a file on its way to another installation: the lines of store/tenant-copy.ts, compressed and then
// encrypted for one reader with age (https://age-encryption.org), as it holds what people and models wrote. The key that
// opens it is made where it is read, and never leaves that machine.

/** A key pair: `identity` opens what was written for `recipient`. */
export const newKey = async () => {
  const identity = await generateIdentity()
  return { identity, recipient: await identityToRecipient(identity) }
}

/** Characters that are compressed at a time. */
const AT_ONCE = 256 * 1024

/** Writes what `fill` gives line by line. The file has its name only once it is whole. */
export const writeTenantFile = async <A>(
  path: string,
  recipient: string,
  fill: (write: (line: string) => Promise<void>) => Promise<A>
): Promise<A> => {
  const encrypter = new Encrypter()
  encrypter.addRecipient(recipient)
  const packed = createGzip()
  const sealed = await encrypter.encrypt(Readable.toWeb(packed) as unknown as globalThis.ReadableStream<Uint8Array>)
  const part = `${path}.part`
  const written = pipeline(
    Readable.fromWeb(sealed as unknown as ReadableStream),
    createWriteStream(part, { mode: 0o600 })
  )
  written.catch(() => {}) // said below, by whoever waits for it then
  // Many lines at a time: compressing each by itself took four fifths of the time of a copy.
  let lines: string[] = []
  let chars = 0
  const flush = async () => {
    const text = lines.join("")
    lines = []
    chars = 0
    // A disk that is full ends the pipeline, and then nothing drains any more.
    if (!packed.write(text)) await Promise.race([once(packed, "drain"), written])
  }
  try {
    const out = await fill(async (line) => {
      if (line.includes("\n")) throw new Error("a row holds a line break")
      lines.push(line, "\n")
      chars += line.length
      if (chars >= AT_ONCE) await flush()
    })
    await flush()
    packed.end()
    await written
    await rename(part, path)
    return out
  } catch (e) {
    packed.destroy()
    throw e
  }
}

/** Reads one back, line by line. One that was changed or cut ends in an error. */
export async function* readTenantFile(path: string, identity: string): AsyncGenerator<string> {
  const decrypter = new Decrypter()
  decrypter.addIdentity(identity)
  const file = createReadStream(path)
  try {
    const opened = await decrypter.decrypt(Readable.toWeb(file) as unknown as globalThis.ReadableStream<Uint8Array>)
    const text = Readable.fromWeb(opened as unknown as ReadableStream)
    const lines = createGunzip()
    // An error of an earlier step reaches the reader of the last.
    text.on("error", (e) => lines.destroy(e))
    text.pipe(lines)
    // Not readline: it also ends a line at characters that a prompt may hold (U+2028).
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let rest: string[] = []
    for await (const chunk of lines) {
      const parts = decoder.decode(chunk as Uint8Array, { stream: true }).split("\n")
      for (const part of parts.slice(0, -1)) {
        rest.push(part)
        yield rest.join("")
        rest = []
      }
      rest.push(parts.at(-1)!)
    }
    if (rest.join("") !== "") throw new Error("the file ends within a line")
  } finally {
    file.destroy()
  }
}
