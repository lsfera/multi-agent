import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { DevAuthenticator, demoUsers } from "./auth";
import { RecordingController, createTemporalController } from "./controller";
import { MemoryStore, seedDemo } from "./store";

// DRAFT dev server: in-memory store, dev auth, demo data. Not a production entry point.
const store = new MemoryStore();
seedDemo(store);
const devAuth = new DevAuthenticator(process.env.DEV_AUTH_SECRET ?? "dev-only-secret", demoUsers);
const controller = process.env.TEMPORAL_ADDRESS ? await createTemporalController() : new RecordingController();
const app = createApp({ store, auth: devAuth, devAuth, controller, ingestToken: process.env.INGEST_TOKEN ?? "dev-ingest" });
await app.ready();
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`control api on :${port} (dev auth, in-memory store)`);
