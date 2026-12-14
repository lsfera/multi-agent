// What a box is tested with: a stand-in model that answers what it is told to and keeps what it was asked, and the
// client that drives one case. Nothing but Node, so the same file serves a test in process and in a container
// (`node -e`), next to an image on a network with no way out.

const standIn = () => {
  let reply = {}
  let asked = []
  return require("node:http").createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (d) => (body += d))
    request.on("end", () => {
      if (request.url === "/_reply") {
        reply = JSON.parse(body)
        asked = []
        return response.end()
      }
      if (request.url === "/_asked") return response.end(JSON.stringify(asked))
      const key = "authorization" in request.headers || "api-key" in request.headers || "x-api-key" in request.headers
      asked.push({ path: request.url, key, body: JSON.parse(body) })
      if (reply.drop) return request.socket.destroy()
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" })
      response.end(reply.text ?? JSON.stringify(reply.body))
    })
  })
}

/** Tells the model what to answer, sends one request to the box, and returns both sides. */
const drive = async (model, box, { reply, method, path, body, bytes }) => {
  await fetch(`${model}/_reply`, { method: "POST", body: JSON.stringify(reply) })
  const sent = bytes ? "x".repeat(bytes) : body
  const response = await fetch(`${box}${path}`, { method, ...(method === "GET" ? {} : { body: sent }) })
  const text = await response.text()
  const asked = await (await fetch(`${model}/_asked`)).json()
  return { status: response.status, text, asked }
}

module.exports = { standIn, drive }
