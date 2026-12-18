# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` has the repo layout, CI and deploy quirks. Read it too. `README.md` is the run reference and lists the in-game controls.

## Commands

Node `>=24.15.0 <25` (`.nvmrc`; `.npmrc` sets `engine-strict`, so `npm install` fails on other versions), npm workspaces (`@cs2d/shared`, `@cs2d/server`, `@cs2d/client`).

```bash
npm install
npm run dev:server        # tsx watch, http + ws on :8090
npm run dev:client        # Vite on :5173 (open this one in the browser)
npm run build             # typecheck, then client (Vite → packages/client/dist); the server has no build step
npm start                 # single process via tsx (a runtime dep): serves built client + game API on :8090 (README covers changing the port)

npm test                  # vitest in shared, server, client (in that order)
npm run test:coverage     # same, with lcov for Sonar
npm run test:integration  # scripts/integration-{round,bots,malformed}.mjs at once (each spawns a real server on a free port)
npm run test:smoke        # after a build: the server serves index.html and its bundle
npm run typecheck             # tsc --noEmit over src + test in all three packages
npm run lint                  # ESLint (eslint.config.mjs), the rules Codacy runs
npm run build:site            # static landing page (site/) → site/dist
npm run test:site             # node:test for the landing page build
```

Run one package, file or test:

```bash
npm test -w @cs2d/server
npm test -w @cs2d/server -- test/room-fire.test.ts
npm test -w @cs2d/shared -- -t "name substring"
npm run test:watch -w @cs2d/shared    # watch mode (shared only)
```

`npm run lint` runs ESLint with `eslint.config.mjs`, the same rules Codacy runs on each PR. There is no format script; `.editorconfig` covers formatting. TypeScript stays on ~6.0 because typescript-eslint 8 supports only versions below 6.1 (Dependabot ignores newer ones).

Other scripts:

- `scripts/headless-client.mjs [name] [sec] [roomCode]` joins a room as a scripted player. It helps test netcode with a second player.
- The Kenney sprites in `packages/client/public/assets/` are committed, not downloaded. `LICENSE.txt` there credits each one (CC0). `client/test/assets.test.ts` fails if a sprite is missing from it. The game falls back to procedural textures without them.
- `site/` is the static landing page, deployed to GitHub Pages by `.github/workflows/pages.yml`. It is not part of the game client and has no npm dependencies.
- `CS2D_FAST=1` makes the server use short round timings. The integration scripts rely on it.

## Architecture

The core idea: **`packages/shared` is a deterministic, dependency-free simulation that the server and the client both run.**

- Server and client import it as TypeScript source, with no build step (`"exports": "./src/index.ts"`).
- Everything public goes through `shared/src/index.ts`.
- A rule that touches movement, combat, economy, vision or the protocol belongs in `shared/`. If you split it between server and client, prediction drifts from the authoritative result.

### Data flow

1. **Client → server** (`shared/src/net/protocol.ts`). JSON messages, with a `t` discriminator and short keys to keep them small. `InputMsg` carries:
   - `s`, a sequence number
   - `b`, the held buttons as a bitmask (the button flags in `protocol.ts`)
   - `a`, the aim angle
   - `k`, the latest server tick the client has seen
2. **Server tick** (`Room.step()` in `server/src/room.ts`, 60Hz):
   - advance the match phase
   - run the bot FSMs
   - update each player
   - update grenades, pickups and win conditions
   - record positions in the lag compensator
   - every 2nd tick, send a snapshot (30Hz)
3. **Server → client.** `SnapshotMsg` holds:
   - players and objects as positional tuples (`PlayerSnap`, `GroundItem`, `NadeSnap`, `ZoneSnap`)
   - `a`, the last input seq processed for this client
   - `me`, the client's private state (`SelfState`)
   - `ev`, one-shot events

   To add a field, edit the `protocol.ts` types, the server's `broadcastSnapshot`, and the client's consumers.

### Server (`packages/server`)

- `app.ts` (`startServer`, started by the thin `index.ts`) is plain `node:http` plus `ws`.
  - `/rooms` lists rooms (Render's health check uses it) and creates a room when a client posts to it.
  - A websocket upgrade names its room in the query string: `?room=` plus the room code.
  - Every other path gets the built client. Unknown paths get `index.html`, so client-side routes work.
- `RoomManager` creates and reaps `Room`s, which have 4-letter codes.
- `Room` owns the state and the tick for one match. Phases (`waiting → freeze → live → planted → round_end → match_end`) and `step()` stay in `room.ts`.
- Each area's rules live in `room/*.ts` (`players`, `buy`, `items`, `bomb`, `rounds`, `combat`, `grenades`, `snapshots`, `afk`), as functions that take the `Room`. Shared types are in `room/types.ts`.
- Bots (`bots/`) are `PlayerConn`s with `ws: null`.
  - `bot.think()` produces the same `InputMsg`s a client sends, and they go through `Room.handleInput`.
  - Never give bots a side door into state. If a bot needs data, expose it the way a client would get it.
  - `pathfinding.ts` works on the compiled map grid.
- `lagcomp.ts` keeps one second of positions. On a shot, `Room` rewinds targets to `clientSeenTick − INTERP_DELAY_TICKS`, so hits match what the shooter saw.

### Client (`packages/client`)

- Phaser scenes: `BootScene` → `GameScene` (world, input, networking glue; the biggest file) + `HudScene` (overlay). The room list, create/join and chat are an HTML overlay (`menu.ts`, `chat.ts`), not Phaser.
- `net/prediction.ts`: `Predictor` applies each input locally with the shared `stepMovement`, then on each snapshot resets to the server position and replays inputs newer than `ack`. `net/interpolation.ts` renders remote players about `INTERP_DELAY_MS` in the past.
- `net/api.ts` and `net/connection.ts` assume the server is on `:8090` when the page is on `:5173` (dev). Otherwise they use the page origin (prod single-server).
- Fog of war is a visibility polygon from `shared/sim/vision.ts`, drawn client-side. Smoke zones block it.
- The server also filters each snapshot per recipient (`broadcastSnapshot`, `server/src/visibility.ts`). A client does not receive enemies it cannot see.
  - Smoke and fire zones get the same filter.
  - A client out of sight of a grenade pop gets only a coarse sound (`h: 1`).
  - Until a counter-terrorist sees the planted bomb, it gets only the site letter.
  - `Room.known` keeps what each player has seen until the round resets.

### Maps

- `compile.ts` compiles each `MapDef` (`shared/src/map/`) once into a `CompiledMap` grid.
- The server uses the grid for collision and pathfinding. The client uses it for the tilemap and prediction.
- `dust2.ts` shows the carve-based authoring pattern.
- `testarena.ts` is the small map the integration tests use.
- Register new maps in `registry.ts`.

### Data-driven content

Weapon and grenade stats live in `weapons.data.ts` and `grenades.data.ts`. Add or tune entries there, and keep behavior in the sim modules. Both data files have tests that check their invariants.

## Testing notes

- Server tests drive `Room` directly. The `packages/server/test/room*.test.ts` files hold helpers; reuse them before writing new ones.
- Client tests run under jsdom, which has no real canvas, so Phaser is replaced by hand-written fakes (`client/test/phaserFakes.ts`).
- If a new scene test needs more of Phaser, extend those fakes.
- `.claude/plans/*.md` hold past audit and fix plans. They are history, not current instructions.
