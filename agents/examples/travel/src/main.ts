import { travelApi } from "./api"

const port = Number(process.env.PORT ?? 8899)
travelApi().server.listen(port, "127.0.0.1", () => console.log(`demo travel API on http://localhost:${port}`))
