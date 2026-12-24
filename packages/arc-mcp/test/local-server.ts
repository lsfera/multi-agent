import { serveLocal } from "../src/local"

// A small server for local.test.ts, started as a program.
serveLocal({
  name: "small",
  version: "1.0.0",
  instructions: "Say it once.",
  tools: [
    {
      name: "say",
      description: "Says a word back",
      inputSchema: {
        type: "object",
        properties: { word: { type: "string" } },
        required: ["word"],
        additionalProperties: false
      },
      changes: false,
      run: async (args) => {
        const { word } = args as { word: string }
        if (word === "throw") throw new Error("broken")
        return { text: word, failed: word === "fail" }
      }
    },
    {
      name: "write",
      description: "Writes",
      inputSchema: { type: "object" },
      changes: true,
      run: async () => ({ text: "", failed: false })
    }
  ]
})
