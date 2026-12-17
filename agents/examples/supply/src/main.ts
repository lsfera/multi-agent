import { supplyApi } from "./api"

const port = Number(process.env.PORT ?? 8898)
supplyApi().server.listen(port, "127.0.0.1", () => console.log(`demo supply API on http://localhost:${port}`))
