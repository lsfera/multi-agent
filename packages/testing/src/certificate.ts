import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

/** A certificate for these names and the authority that signed it, made with the `openssl` of this machine. */
export const certificate = async (names: readonly string[] = ["localhost"]) => {
  const dir = await mkdtemp(join(tmpdir(), "test-tls-"))
  const openssl = (...args: string[]) => promisify(execFile)("openssl", args, { cwd: dir })
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`]
  try {
    await openssl("req", "-x509", ...key("ca"), "-out", "ca.pem", "-days", "2", "-subj", "/CN=test authority")
    await openssl("req", "-new", ...key("server"), "-out", "server.csr", "-subj", "/CN=test server")
    // Not the authority's own certificate: a client may refuse one that says it is an authority.
    const alternatives = names.map((name) => `DNS:${name}`).join(",")
    await writeFile(join(dir, "ext"), `basicConstraints=CA:FALSE\nsubjectAltName=${alternatives}\n`)
    await openssl(
      ...["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"],
      ...["-out", "server.pem", "-days", "2", "-extfile", "ext"]
    )
    const [ca, cert, serverKey] = await Promise.all(
      ["ca.pem", "server.pem", "server.key"].map((f) => readFile(join(dir, f), "utf8"))
    ) as [string, string, string]
    return { ca, cert, key: serverKey }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
