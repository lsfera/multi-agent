import { type AddressInfo, connect, createServer, type Socket } from "node:net"
import type { StartedTestContainer } from "testcontainers"

/**
 * A container's port as this machine's own loopback address: what a hosted catalog entry may give without TLS, also
 * where the tests reach containers by another name (a devcontainer). `cut` makes it stop answering.
 */
export const onLoopback = (container: StartedTestContainer, port: number) =>
  relay(container.getHost(), container.getMappedPort(port))

/** The same for any address. */
export const relay = async (host: string, port: number) => {
  let down = false
  const open = new Set<Socket>()
  const server = createServer((from) => {
    if (down) return void from.destroy()
    const to = connect(port, host)
    for (const socket of [from, to]) {
      open.add(socket)
      socket.on("error", () => socket.destroy())
      socket.on("close", () => open.delete(socket))
    }
    from.pipe(to).pipe(from)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const drop = () => open.forEach((socket) => socket.destroy())
  return {
    port: (server.address() as AddressInfo).port,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut: (now: boolean) => {
      down = now
      if (now) drop()
    },
    close: async () => {
      drop()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
