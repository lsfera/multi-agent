import { createServer } from "node:http"
import type { Reply } from "./step"

// The box's whole surface: GET /ping and POST /invocations on one port, the shape AWS AgentCore Runtime expects
// [Unverified against it]. It has no authentication of its own: only its runtime may be able to reach it.

export const MAX_BODY = 4 * 1024 * 1024

export const boxServer = (answer: (body: unknown, signal: AbortSignal) => Promise<Reply>) =>
  createServer((request, response) => {
    const send = ({ status, body }: Reply) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(body))
    }
    const refuse = (status: number, error: string) => send({ status, body: { error, retryable: false } })
    if (request.method === "GET" && request.url === "/ping") return send({ status: 200, body: { status: "Healthy" } })
    if (request.method !== "POST" || request.url !== "/invocations") return refuse(404, "not found")

    const chunks: Buffer[] = []
    let size = 0
    // Past the limit the rest is read and dropped, so the caller gets the answer instead of a broken connection.
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    request.on("end", () => {
      if (size > MAX_BODY) return refuse(413, "request too large")
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        return refuse(400, "not JSON")
      }
      // A caller that hangs up stops the model call: nobody is left to use the answer.
      const gone = new AbortController()
      response.on("close", () => gone.abort())
      answer(body, gone.signal).then(
        send,
        () => send({ status: 500, body: { error: "the box failed", retryable: true } })
      )
    })
  })
