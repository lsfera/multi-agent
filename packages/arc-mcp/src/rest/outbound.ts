import { lookup, type LookupAddress, type LookupAllOptions } from "node:dns"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"

// How the platform reaches an address that nobody reviewed: the REST server an API, whose base URL an administrator
// chose, and a worker an agent elsewhere that was added in the console. Unless the operator listed the host, it must be
// https and resolve only to public addresses. The check happens on the address actually connected to, not on an earlier
// lookup, and redirects are not followed.

const TIMEOUT_MS = 3000

export type OutboundFailure = "blocked_address" | "unreachable" | "timeout" | "refused" | "too_large"

// Two lists: a rule for IPv4-mapped IPv6 addresses in the same list would also match every IPv4 address.
const internalV4 = new BlockList()
for (
  const [net, bits] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["224.0.0.0", 3],
    // Azure's own services listen on this one public address inside its machines.
    ["168.63.129.16", 32]
  ] as const
) internalV4.addSubnet(net, bits, "ipv4")

const internalV6 = new BlockList()
for (
  const [net, bits] of [
    ["::", 96],
    ["::ffff:0:0", 96],
    ["::ffff:0:0:0", 96],
    // Addresses that carry an IPv4 one, which may be internal: translated (NAT64, ours and a network's own), Teredo, 6to4.
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["2001::", 32],
    ["2002::", 16],
    ["100::", 64],
    ["fc00::", 7],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8]
  ] as const
) internalV6.addSubnet(net, bits, "ipv6")

/** Anything that is not an address counts as internal: it cannot be judged. */
export const isInternalAddress = (address: string) => {
  const family = isIP(address)
  if (family === 4) return internalV4.check(address, "ipv4")
  return family === 6 ? internalV6.check(address, "ipv6") : true
}

const coded = (code: string, message: string) => Object.assign(new Error(message), { code })
const blocked = () => coded("EBLOCKED", "blocked address")

/** How names resolve and which addresses are inside: the system's, unless a test says otherwise. No setting changes it. */
export interface Network {
  readonly resolve?: (
    hostname: string,
    options: LookupAllOptions,
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
  ) => void
  readonly isInternal?: (address: string) => boolean
}

const publicOnly =
  ({ isInternal = isInternalAddress, resolve = lookup }: Network = {}): LookupFunction =>
  (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 4)
      const first = addresses[0]
      if (!first || addresses.some((a) => isInternal(a.address))) return callback(blocked(), "", 4)
      if (options.all) return callback(null, addresses)
      callback(null, first.address, first.family)
    })
  }

/** A URL's host as it is looked up and listed: an IPv6 address without its brackets. */
const bare = (url: URL) => url.hostname.replace(/^\[|\]$/g, "")

/**
 * What is refused before anything is looked up. A literal address is connected to without a lookup, so it is judged here.
 */
const refusedAhead = (url: URL, trusted: boolean, isInternal = isInternalAddress) => {
  if (url.protocol !== "https:" && url.protocol !== "http:") return true
  const host = bare(url)
  return !trusted && (url.protocol !== "https:" || (isIP(host) !== 0 && isInternal(host)))
}

/** What to send, and how much of the answer may be read. */
export interface Outgoing {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  body?: string
  /** The body's media type. */
  type?: string
  maxBytes: number
}

/** One request. */
export const send = (
  url: URL,
  headers: Record<string, string>,
  internalHosts: ReadonlySet<string>,
  out: Outgoing
): Promise<{ body: string } | { failure: OutboundFailure; status?: number }> => {
  const { body } = out
  const trusted = internalHosts.has(bare(url))
  if (refusedAhead(url, trusted)) return Promise.resolve({ failure: "blocked_address" })
  return new Promise((resolve) => {
    const failed = (error: NodeJS.ErrnoException) =>
      resolve({
        failure: error.code === "EBLOCKED" ? "blocked_address" : error.name === "AbortError" ? "timeout" : "unreachable"
      })
    const connect = url.protocol === "https:" ? httpsRequest : httpRequest
    const request = connect(url, {
      agent: false,
      method: out.method,
      headers: {
        ...headers,
        accept: "application/json",
        ...(body === undefined
          ? {}
          : { "content-type": out.type ?? "application/json", "content-length": String(Buffer.byteLength(body)) })
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(trusted ? {} : { lookup: publicOnly() })
    }, (response) => {
      const status = response.statusCode ?? 0
      if (status < 200 || status >= 300) {
        response.resume()
        return resolve({ failure: "refused", status })
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size <= out.maxBytes) return void chunks.push(chunk)
        resolve({ failure: "too_large" })
        request.destroy()
      })
      response.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8") }))
      response.on("error", failed)
    })
    request.on("error", failed)
    request.end(body)
  })
}

// The same guard as a `fetch`, for a client that takes one.

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const NO_BODY: ReadonlySet<number> = new Set([204, 205, 304])

/** As `fetch` says that a request has no answer: a TypeError whose cause says why. */
const failed = (cause: unknown) => new TypeError("fetch failed", { cause })

const headersOf = (raw: readonly string[]) => {
  const headers = new Headers()
  for (let i = 0; i < raw.length; i += 2) headers.append(raw[i]!, raw[i + 1]!)
  return headers
}

/** Why a request of `guardedFetch` has no answer. `refused`: it was sent elsewhere, which is not followed. */
export const fetchFailure = (e: unknown): { failure: OutboundFailure; status?: number } => {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return { failure: "timeout" }
  const cause = (e as { cause?: { code?: unknown; status?: unknown } } | undefined)?.cause
  if (cause?.code === "EREDIRECT") return { failure: "refused", status: cause.status as number }
  if (cause?.code === "EBLOCKED") return { failure: "blocked_address" }
  return { failure: cause?.code === "ETOOLARGE" ? "too_large" : "unreachable" }
}

/**
 * A `fetch` that keeps to the outside of the network, but for the hosts listed: plain http and an address inside only
 * to those. It follows no redirect, reads an answer whole and no more of it than `maxBytes` says for the method, and
 * gives up only when the request's signal does.
 */
export const guardedFetch = (
  internalHosts: ReadonlySet<string>,
  maxBytes: (method: string) => number,
  network: Network = {}
): typeof fetch =>
  (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    // A Request refuses what is no address, and an address with a name and a password in it.
    const asked = new Request(input, init)
    const url = new URL(asked.url)
    const trusted = internalHosts.has(bare(url))
    if (refusedAhead(url, trusted, network.isInternal)) throw failed(blocked())
    const body = asked.body === null ? undefined : Buffer.from(await asked.arrayBuffer())
    const { signal } = asked
    signal.throwIfAborted()
    const most = maxBytes(asked.method)
    return new Promise<Response>((resolve, reject) => {
      let settled = false
      const end = (finish: () => void) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", abandon)
        finish()
      }
      const fail = (error: unknown) => {
        end(() => reject(error))
        request.destroy()
      }
      const abandon = () => fail(signal.reason)
      let answered = false
      const connect = url.protocol === "https:" ? httpsRequest : httpRequest
      const request = connect(url, {
        agent: false,
        method: asked.method,
        headers: {
          ...Object.fromEntries(asked.headers),
          ...(body ? { "content-length": String(body.length) } : {})
        },
        ...(trusted ? {} : { lookup: publicOnly(network) })
      }, (response) => {
        answered = true
        const status = response.statusCode ?? 0
        if (REDIRECTS.has(status)) return fail(failed({ code: "EREDIRECT", status, message: "unexpected redirect" }))
        const chunks: Buffer[] = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size <= most) return void chunks.push(chunk)
          fail(failed(coded("ETOOLARGE", "the answer is too large")))
        })
        response.on("end", () => {
          try {
            const answer = NO_BODY.has(status) ? null : Buffer.concat(chunks)
            const headers = headersOf(response.rawHeaders)
            const made = new Response(answer, { status, headers })
            end(() => resolve(made))
          } catch (e) {
            fail(failed(e))
          }
        })
        response.on("error", (e) => fail(failed(e)))
      })
      signal.addEventListener("abort", abandon, { once: true })
      request.on("error", (e) => fail(failed(e)))
      // Closed with no answer and no error: a switch of protocols, which nobody asked for.
      request.on("close", () => {
        if (!answered) fail(failed(coded("ECONNRESET", "closed without an answer")))
      })
      request.end(body)
    })
  }) as typeof fetch
