// Bundles a program for an image (P0 spike, docs/production-plan.md Part 2): the API, the worker, or one of the operator's.
//   node --import tsx deploy/bundle/build.mjs <one of `entries`> <out dir>
// Our packages and the third-party code go into one file. Left out: what cannot be inlined, Temporal's native
// worker and the Cedar WebAssembly module (loaded from node_modules at run time). The worker also gets the workflow's
// code built ahead (workflow-bundle.js; run it with WORKFLOW_BUNDLE=<that file>). tsx is only for this build:
// the workflow's source imports TypeScript without extensions. bundled/<entry>/ says which packages went into the file.
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { keepNames } from "./bundled.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const { build } = createRequire(join(root, "apps/box/package.json"))("esbuild") // the repo's one esbuild
const entries = {
  api: "packages/control-api/src/edge/server.ts",
  move: "packages/control-api/src/edge/move/main.ts",
  worker: "apps/worker/src/main.ts",
  installer: "apps/installer/src/main.ts",
  operator: "apps/operator/src/main.ts",
  "temporal-access": "apps/temporal-access/src/main.ts",
  "platform-config": "packages/arc-config/src/main.ts"
}
const runtimeModules = ["@temporalio/worker", "@temporalio/core-bridge", "@cedar-policy/cedar-wasm"]

const [target, out] = process.argv.slice(2)
if (!(target in entries) || !out) {
  console.error("usage: node --import tsx deploy/bundle/build.mjs <" + Object.keys(entries).join("|") + "> <out dir>")
  process.exit(2)
}
const nameOf = (path) => path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/")
const keep = {
  name: "keep",
  setup: (b) =>
    b.onResolve(
      { filter: /^[^./]/ },
      (a) => runtimeModules.includes(nameOf(a.path)) ? { path: a.path, external: true } : undefined
    )
}
await mkdir(out, { recursive: true })
const result = await build({
  entryPoints: [join(root, entries[target])],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: join(out, `${target}.mjs`),
  metafile: true,
  plugins: [keep],
  logLevel: "warning",
  // Some inlined packages still use require.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" }
})
const [{ bytes, inputs }] = Object.values(result.metafile.outputs)
const used = Object.keys(inputs).filter((file) => inputs[file].bytesInOutput > 0).map((file) => resolve(file))
console.log(`${target}.mjs`, bytes, "bytes,", await keepNames(used, join(out, "bundled", target)), "packages")
if (target === "worker") {
  const { bundleWorkflowCode } = createRequire(join(root, "apps/worker/package.json"))("@temporalio/worker")
  const { workflowsPath } = await import(join(root, "packages/arc-runtime/src/workflows-path.ts"))
  const { code } = await bundleWorkflowCode({ workflowsPath })
  await writeFile(join(out, "workflow-bundle.js"), code)
  console.log("workflow-bundle.js", code.length, "bytes")
}
