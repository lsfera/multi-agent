import { Effect } from "effect"
import { createServer } from "node:http"

// An invented parcels API with its OpenAPI document and a subscription key, so the example depends on no real service.

export const KEY_HEADER_NAME = "Ocp-Apim-Subscription-Key"

export const parcels = [
  { id: "P-1001", status: "sent", city: "Rome", valueEur: 45, recipient: "Ada Rossi" },
  { id: "P-1002", status: "lost", city: "Milan", valueEur: 300, recipient: "Bruno Verdi" },
  { id: "P-1003", status: "lost", city: "Rome", valueEur: 120, recipient: "Carla Bianchi" },
  { id: "P-1004", status: "delivered", city: "Turin", valueEur: 60, recipient: "Dario Neri" },
  { id: "P-1005", status: "sent", city: "Naples", valueEur: 210, recipient: "Elena Gallo" },
  { id: "P-1006", status: "delivered", city: "Rome", valueEur: 95, recipient: "Fabio Conti" },
  { id: "P-1007", status: "lost", city: "Rome", valueEur: 80, recipient: "Gina Greco" },
  { id: "P-1008", status: "lost", city: "Naples", valueEur: 15, recipient: "Ivo Fontana" }
]

export const openApi = {
  openapi: "3.0.3",
  info: { title: "Parcels", version: "1" },
  paths: {
    "/parcels": {
      get: {
        operationId: "listParcels",
        summary: "List parcels with their status, destination city, value in euros and recipient",
        parameters: [{
          name: "status",
          in: "query",
          description: "Only parcels with this status",
          schema: { type: "string", enum: ["sent", "lost", "delivered"] }
        }]
      },
      post: { operationId: "createParcel" }
    },
    "/parcels/{parcelId}": {
      get: {
        operationId: "getParcel",
        summary: "One parcel by id",
        parameters: [{ name: "parcelId", in: "path", required: true, schema: { type: "string" } }]
      }
    }
  }
}

export interface Received {
  url: string
  key: string
}

/** Serves the API on a local port for as long as the scope lives, recording what it was asked. */
export const parcelsApi = (key: string) =>
  Effect.gen(function*() {
    const received: Received[] = []
    const server = createServer((request, response) => {
      const given = String(request.headers[KEY_HEADER_NAME.toLowerCase()] ?? "")
      received.push({ url: request.url ?? "", key: given })
      if (given !== key) return void response.writeHead(401).end()
      const url = new URL(request.url ?? "", "http://parcels")
      if (url.pathname === "/v1/parcels") {
        const status = url.searchParams.get("status")
        return void response.end(JSON.stringify(parcels.filter((p) => !status || p.status === status)))
      }
      const one = parcels.find((p) => url.pathname === `/v1/parcels/${p.id}`)
      if (!one) return void response.writeHead(404).end()
      response.end(JSON.stringify(one))
    })
    yield* Effect.acquireRelease(
      Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
      () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())))
    )
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    return { baseUrl: `http://127.0.0.1:${port}/v1`, received }
  })
