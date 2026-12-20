import { backOfficeApi } from "./api"

const port = Number(process.env["PORT"] ?? 8898)
backOfficeApi().server.listen(port, "127.0.0.1", () => console.log(`back office (made up) on http://127.0.0.1:${port}`))
