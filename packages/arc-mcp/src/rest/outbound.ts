import { lookup } from "node:dns"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"

// The one way the REST server reaches an API. An administrator chooses the base URL, so it is checked here: unless the
// operator listed the host, it must be https and resolve only to public addresses. The check happens on the address
// actually connected to, not on an earlier lookup, and redirects are not followed.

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
    ["224.0.0.0", 3]
  ] as const
) internalV4.addSubnet(net, bits, "ipv4")

const internalV6 = new BlockList()
for (
  const [net, bits] of [
    ["::", 96],
    ["::ffff:0:0", 96],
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

const blocked = () => Object.assign(new Error("blocked address"), { code: "EBLOCKED" })

const publicOnly: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4)
    const first = addresses[0]
    if (!first || addresses.some((a) => isInternalAddress(a.address))) return callback(blocked(), "", 4)
    if (options.all) return callback(null, addresses)
    callback(null, first.address, first.family)
  })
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
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const trusted = internalHosts.has(host)
  // A literal address is connected to without a lookup, so it is judged here.
  if (!trusted && (url.protocol !== "https:" || (isIP(host) !== 0 && isInternalAddress(host)))) {
    return Promise.resolve({ failure: "blocked_address" })
  }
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
      ...(trusted ? {} : { lookup: publicOnly })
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
