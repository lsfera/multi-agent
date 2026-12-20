# Showcase recordings

One video per example: a person at the console (Playwright, with its own video recorder) over a demo that is running
with a real model. Not part of CI: a run takes minutes, needs a model, and the videos are not kept in git
(`showcase/videos/`).

| Video | Demo to start | Test |
|---|---|---|
| 04 holidays | `pnpm demo holidays --fresh` | `single` with `SHOWCASE_DEMO=holidays` |
| 05 travel chat | `pnpm demo travel --fresh` | `single` with `SHOWCASE_DEMO=travel` |
| 07 two platforms | `pnpm demo supply --fresh` | `supply` |
| 08 dependency review | any demo with internet, for example `holidays` | `dependencies` |
| 09 to 11 revenue | `pnpm demo revenue --fresh` | `revenue` |
| 12 to 15 patterns | `pnpm demo patterns --fresh` | `patterns` |

Not recorded: 01 refund, 02 triage, 03 staff, 06 support (no demo command yet; the last two need the shop and staff
databases), `trip` (needs Docker and a public MCP server), `travel-stripe` (needs a Stripe test key).

```sh
# The model: Ollama on :11434 (the worker's OLLAMA_URL; the specs name qwen3.8:27b-mlx).
# The browser: Playwright's image, as for the e2e tests: eval "$(e2e/browser-server.sh)"
pnpm demo patterns --fresh                      # in one terminal
pnpm --filter @agent-platform/console showcase patterns   # in another; the videos land in showcase/videos
```

The tests wait for the real model, so they take as long as it does (a reflection run is minutes), and what the
model says differs from one take to the next. A test that fails leaves its video in `test-results/`.
