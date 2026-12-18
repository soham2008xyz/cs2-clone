# AGENTS.md

## Repo layout

- npm workspaces, using ES modules (`"type": "module"`).
- Node `>=24.15.0 <25`. `.nvmrc` pins it, and both workflows read that file. `engine-strict=true` in `.npmrc` enforces it.
- `packages/shared`: pure TypeScript deterministic simulation + wire protocol. Source of truth (no Phaser/Node APIs). Exports from `src/index.ts`.
- `packages/server`: Node + `ws`. `RoomManager` hosts `Room`s (60Hz tick, 30Hz snapshots). Bots are players with `ws: null` and go through the exact same input path as network clients.
- `packages/client`: Phaser 3 + Vite (jsdom for tests). Client prediction + reconciliation for local player, snapshot interpolation for others, visibility-polygon fog of war.

## Commands

- `npm install`
- Dev: `npm run dev:server` serves ws and http on :8090.
- Dev: `npm run dev:client` serves the client on :5173. Open that one in the browser.
- Build: `npm run build` typechecks all packages first.
- After the typecheck, Vite builds the client. The output lands in `packages/client/dist/`.
- The server has no build step. It runs its source through `tsx`, a runtime dependency.
- Prod (single-server): `npm start` serves the built client from `packages/client/dist/` and the game/ws API on :8090. No Vite needed.
- Tests: `npm test` runs Vitest for shared, server and client.
- `npm run test:coverage` does the same and writes coverage.
- Integration: `npm run test:integration` runs the scripts below at once, through `scripts/integration-all.mjs`.
- Each integration script starts its own server on a free port.
- To run one script alone: `node scripts/<name>.mjs`.
- `scripts/integration-round.mjs`: 2-client round/economy/utility e2e.
- `scripts/integration-bots.mjs`: 5v5 bot-vs-bot on every registered map at once. Set `CS2D_ITEST_MAP=mirage,inferno` to pick maps.
- The bots script skips its utility check on maps without utility spots, such as testarena.
- `scripts/integration-malformed.mjs`: sends bad client input and checks the server stays up.
- Smoke: `npm run test:smoke` checks that the server serves the built client.
- Run `npm run build` before the smoke test.
- Typecheck (src + tests, all packages): `npm run typecheck`.

## Architecture details (high signal)

- All game rules live in `shared/` (movement/collision/weapons+data/grenades/bomb/round/economy/vision/sim). Keep new rules/protocol there, not split across client/server.
- Network protocol types live under `packages/shared/src/net/` (snapshot + messages). Server broadcasts snapshots at 30Hz; sim ticks at 60Hz.
- Pathfinding and the bot state machines (FSMs) are in `packages/server/src/bots/`. Bots use the same input path as humans.
- Map authoring: add a `MapDef` in `packages/shared/src/map/`, then register it in `registry.ts`. Copy the pattern in `packages/shared/src/map/dust2.ts`.
- The client tilemap and server collision come from the same compiled grid.
- Client prediction/interpolation in `packages/client/src/net/` (prediction.ts, interpolation.ts). Fog/vision handled on client render.

## Build, CI, deploy quirks

- CI (`.github/workflows/test.yml`, Node 24) installs with `npm ci --ignore-scripts`. It skips the esbuild postinstall on purpose.
- CI has three jobs:
  - `test` runs `test:coverage`, `typecheck` (all packages, tests included) and `lint`.
  - `test` then builds the client and runs `test:smoke`.
  - `test` also tests the landing page (`site/`, plain Node, no deps) with `test:site`.
  - `test` builds the landing page with `build:site`.
  - `test` uploads the lcov files as the `coverage` artifact.
  - `integration` runs `test:integration` on its own runner, beside `test`.
  - `sonar` waits for `test`, downloads `coverage` and runs the SonarCloud scan, beside `integration`.
- `SONAR_TOKEN` is set only on the token check and scan steps, never job-wide.
- The `sonar` job skips its steps when the token is unset, so PRs from forks skip the scan.
- Each job has a 15-minute timeout. A new push to a PR cancels its older run.
- Landing page (`.github/workflows/pages.yml`): pushes to `main` touching `site/**` or `README.md` deploy `site/dist` to GitHub Pages. The controls table is generated from README's `## Controls` table, and the build fails if that table disappears.
- Render (`render.yaml`, free tier):
  - `buildCommand` is `npm ci --include=dev --ignore-scripts && npm run build`.
  - The build needs the dev deps (Vite, TypeScript). The runtime does not.
  - `startCommand` runs `node --import tsx packages/server/src/index.ts` directly.
  - npm does not pass SIGTERM on, and the graceful shutdown in `server/src/shutdown.ts` needs it.
  - `healthCheckPath: /rooms`.
  - Render deploys `main` only after GitHub checks pass (`autoDeployTrigger: checksPass`).
  - Free sleeps after 15m idle, so the first request after idle can be slow.
- Single-server prod: the server serves the built client from `packages/client/dist/`. In dev, the server and the Vite client run separately.
- Coverage reports consumed by Sonar: `packages/*/coverage/lcov.info`. Sonar excludes `**/test/**`, `scripts/**`, `site/**`, `**/vite.config.ts`, `**/vitest.config.ts`.

## Cursor Cloud specific instructions

- The Cloud Agent `install` and `start` scripts live in `.cursor/`.
- `install.sh` installs Node 24 into `/usr/local/bin`, then runs `npm ci --ignore-scripts`.
- `start.sh` starts `dev:server` on `:8090` and Vite on `:5173`, in tmux.
- Put `/usr/local/bin` first in the shell's search path, so Node 24 wins over the image default.
- Manual testing in the browser: open `http://localhost:5173`, enter a name, then pick **Quick Match vs Bots** or **Create Room**.
- Server health: open `http://localhost:8090/rooms`; it should list rooms.
- Integration and smoke scripts spawn their own server on a free port (`PORT=0`, via `scripts/lib/spawn-server.mjs`), so running dev servers do not clash with them.

## Development gotchas

- Prefer executable sources of truth (package.json scripts, CI, render.yaml) over prose when they conflict. `README.md` is the run reference.
- Vitest across all packages (`@vitest/coverage-v8`). Client uses `jsdom`. Shared is framework-free.
- Integration scripts are plain Node (`.mjs`) and spawn local processes; they are part of CI verification.
- `.claude/plans/` holds past plans. Skip them for small changes; read them before a large structural change.
- When extending, follow existing data-driven patterns (weapons/grenades stats are data in `weapons.data.ts`/`grenades.data.ts`, not embedded logic).
