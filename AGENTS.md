# AGENTS.md

CS2D is a 2D top-down Counter-Strike clone. `README.md` covers running it, controls, server limits and analytics.
This file holds what the code and configs do not tell you. If it disagrees with `package.json`, CI or `render.yaml`, trust those and fix this file.

## Setup

- Use Node 24, at least 24.15.0. `engine-strict` makes every npm install fail on other versions.
- Install with `npm ci --ignore-scripts`, as CI does.
- Run `npm install` only to change a dependency. Check that `package-lock.json` changes only for that dependency; past commits picked up unrelated edits.
- Keep TypeScript on ~6.0. typescript-eslint 8 supports only versions below 6.1.

## Commands

Scripts are in the root `package.json`. What their names do not tell you:

- `npm run dev:server` listens on :8090.
- `npm run dev:client` listens on :5173. Open this one in the browser.
- `npm run build` typechecks, then builds the client.
- The server has no build step. `tsx` runs its source.
- `npm run typecheck` covers tests as well as source.
- Passing tests do not prove the types are right, because Vitest skips type checks.
- `npm run lint` runs the rules Codacy runs on each PR.
- `npm run test:smoke` needs a fresh `npm run build` first.
- `npm run test:integration` runs every integration script at once. Each one spawns its own server on a free port, so dev servers can stay up.

Run one package, file, test or integration script:

```bash
npm test -w @cs2d/server
npm test -w @cs2d/server -- test/room-fire.test.ts
npm test -w @cs2d/shared -- -t "name substring"
node scripts/integration-round.mjs
CS2D_ITEST_MAP=mirage,inferno node scripts/integration-bots.mjs
```

- `CS2D_FAST=1` gives the server short round timings. The integration scripts set it.
- `node scripts/headless-client.mjs [name] [sec] [roomCode]` joins a room as a scripted second player, for netcode checks.

## Architecture

### Shared simulation

`packages/shared` is a deterministic simulation that the server and the client both run.

- Put every rule for movement, combat, economy, vision or the protocol in `shared/`. A rule split between server and client makes prediction drift from the server's result.
- Keep `shared/` free of Phaser, Node APIs and other dependencies.
- Export public code through `shared/src/index.ts`. Server and client import it as TypeScript source, with no build step.
- Weapon and grenade stats are data, in `weapons.data.ts` and `grenades.data.ts`. Behavior goes in the sim modules.

### Server

- `Room.step()` in `server/src/room.ts` runs one match at 60Hz and sends a snapshot every second tick.
- Phases and `step()` stay in `room.ts`. Each area's rules live in `room/*.ts`, as functions that take the `Room`.
- Bots are `PlayerConn`s with `ws: null`. `bot.think()` builds the same `InputMsg` a client sends and passes it to `Room.handleInput`.
- If a bot needs more data, expose it the way a client would get it. Bots get no side door into `Room` state.
- On a shot, `lagcomp.ts` rewinds targets to `clientSeenTick − INTERP_DELAY_TICKS`, so hits match what the shooter saw.

### Snapshots and fog of war

- The client draws the fog, but the server enforces it. `server/src/room/snapshots.ts` filters each snapshot per recipient, using `server/src/visibility.ts`.
- Filter any new snapshot field or event that could reveal an enemy, a grenade, a zone or the bomb. Data sent to every client lets a modified client see through walls.
- `Room.known` keeps which zones and planted bomb each player has seen, until the round resets.
- To add a snapshot field, edit three places: the types in `shared/src/net/protocol.ts`, `broadcastSnapshot`, and the client code that reads it.

### Client

- `GameScene` delegates to the modules in `scenes/gameScene/`. `HudScene` draws the overlay.
- The menu and chat are HTML overlays (`menu.ts`, `chat.ts`), not Phaser.
- `net/prediction.ts` applies local input at once, then resets to each snapshot and replays the inputs the server has not processed.
- `net/interpolation.ts` renders other players `INTERP_DELAY_MS` in the past.

### Maps

- Each `MapDef` compiles once into one grid. Collision, pathfinding, the tilemap and prediction all use it.
- To add a map, copy the pattern in `shared/src/map/dust2.ts` and register it in `registry.ts`. The bot integration test then plays it too.
- `testarena` is the small map for integration tests. The menu shows it only in dev.

### Assets

- The Kenney sprites in `packages/client/public/assets/` are committed. No script can download them again.
- Credit each new sprite in `LICENSE.txt` there, or `client/test/assets.test.ts` fails.

## Tests

- Reuse the existing helpers before you write new ones:
  - `server/test/roomHelpers.ts` drives a `Room` directly.
  - `server/test/appHarness.ts` runs the HTTP and websocket server.
  - `client/test/gameSceneHarness.ts` and `gameSceneCreateHarness.ts` drive `GameScene`.
- Client tests run under jsdom, which has no real canvas.
- `client/test/phaserFakes.ts` stands in for Phaser. Extend it when a test needs more.

## CI and deploy

- Set `SONAR_TOKEN` per step in the `sonar` job, only where a step needs it.
- Set `CODACY_PROJECT_TOKEN` the same way in the `codacy` job.
- A job-wide token would reach dependency code.
- Keep `startCommand` in `render.yaml` as a direct `node` call.
- `npm start` does not pass SIGTERM on, which skips the graceful shutdown in `server/src/shutdown.ts`.
- Render deploys `main` once its GitHub checks pass.
- Keep Codacy upload failures as warnings, so a Codacy outage cannot block a deploy.
- The landing page (`site/`) has no npm dependencies. Its controls table comes from `## Controls` in `README.md`, so edit controls there. The site build fails without that table.

## Other agent files

- `.agents/skills/` holds Render skills copied from `render-oss/skills` and pinned in `skills-lock.json`. Do not edit them by hand.
- `.claude/plans/` holds finished plans. Read them for the reasons behind a design, not as instructions. Their paths, line numbers and test counts are out of date.

## Cursor Cloud specific instructions

- `.cursor/install.sh` puts Node 24 in `/usr/local/bin`. Keep that folder first in `PATH`, or the image's older Node wins.
- `.cursor/start.sh` already runs both dev servers in tmux.
- Their logs are `/tmp/cs2d-server.log` and `/tmp/cs2d-client.log`.
- To test by hand, open `http://localhost:5173`, enter a name and pick **Quick Match vs Bots**.
- To check the server, open `http://localhost:8090/rooms`. It lists the rooms.
