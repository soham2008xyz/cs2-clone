# CS2D

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Phaser](https://img.shields.io/badge/Phaser-000000?logo=phaser&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)
![ws](https://img.shields.io/badge/ws-100000?logo=socketdotio&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-729B1B?logo=vitest&logoColor=white)
![Render](https://img.shields.io/badge/Render-46E3B7?logo=render&logoColor=white)

A 2D top-down Counter-Strike clone (GTA-1/2 style camera) with MR12 rounds,
economy, utility, bots, and online multiplayer. Built with Phaser 3 + Vite
(client), Node.js + ws (server), and a shared pure-TypeScript simulation
package used by both.

**Play:** <https://cs2d.sohambanerjee.me/> · **Landing page:**
<https://soham2008xyz.github.io/cs2-clone/>

## Running locally

```bash
npm install
npm run dev:server   # http/ws on :8090
npm run dev:client   # browser client on :5173 (open this in your browser)
```

Open the client, pick a name, and either **Quick Match vs Bots**, **Create
Room** (share the 4-letter code with a friend), or **Join Room** with a code.
Quick Match plays Dust II; **Create Room** lets you pick a map: Dust II
(`dust2`), Mirage (`mirage`) or Inferno (`inferno`).

### Single-server (production) mode

```bash
npm run build   # type-checks all packages, then builds the client bundle
npm start       # serves the built client AND the game API/ws on :8090
```

Then open <http://localhost:8090> — no Vite needed; one Node process runs
the whole game. Set `PORT` to listen somewhere else.

The server runs its TypeScript source through `tsx`, a runtime dependency, so
`npm ci --omit=dev && npm start` works once the client is built. Building
needs the dev dependencies (Vite, TypeScript).

## Deployment

Deployed on [Render](https://render.com)'s free Web Service tier, configured
via `render.yaml` at the repo root — Render builds and runs the same
single-server production mode described above, so the one process serves
the client and the game/ws API from one URL. Render sets `PORT`, and the
server listens on it. Pushing to `main` auto-deploys.

Free-tier caveat: the service sleeps after 15 minutes with no inbound
traffic, so the *first* request after a long idle period can take up to
about a minute to wake up. Once a room has active players, ongoing
WebSocket traffic keeps it awake — the slow case is specifically the
first connection after idle, not mid-game.

### Landing page

The marketing page lives in `site/` and is plain HTML/CSS, separate from the
game client. `npm run build:site` writes it to `site/dist/` and fills in the
controls table from the **Controls** section below, so edit controls here,
not in `site/`. `npm run test:site` checks the build.

The `Landing Page` workflow (`.github/workflows/pages.yml`) publishes it to
GitHub Pages at <https://soham2008xyz.github.io/cs2-clone/> on every push to
`main` that touches `site/` or this README. It needs a one-time setting:
**Settings → Pages → Source: GitHub Actions**. "Play now" points at
<https://cs2d.sohambanerjee.me/>; set the `CS2D_GAME_URL` repository variable
to point it somewhere else.

### Analytics

The game client and the landing page can report to the same Google Analytics 4
property (`G-78Z8QWX50W` by default). Analytics is **opt-in**: neither loads
anything from Google until the visitor turns on "Share usage stats" (in the
game menu's **Privacy** section, or in the landing page footer). The choice is
stored in `localStorage` under `cs2d:analytics` (`on` or `off`), per site, so
the game and the landing page each ask on their own. Do Not Track and Global
Privacy Control keep analytics off and lock the switch, whatever is stored.
Turning the switch off stops further reports and deletes the `_ga` cookies.
No player names, chat or room codes are sent.

- **Game client** (`packages/client/src/analytics.ts`): the ID is read at build
  time from `VITE_GA_MEASUREMENT_ID`. Unset or empty means the default ID in
  `npm run build` and no tracking in `npm run dev:client` or tests; `off`
  disables it everywhere (the menu switch then shows as off and locked). To try
  it locally, run `VITE_GA_MEASUREMENT_ID=G-XXXXXXX npm run dev:client`, turn
  the switch on and watch GA's DebugView. On Render, add
  `VITE_GA_MEASUREMENT_ID` under the service's **Environment** settings (it is
  baked in at build time, so redeploy after changing it).
  Events: `page_view`, `match_start` (`method`: quick_match / create_room /
  join_code / join_list, `map`, `mode`: bots / online), `match_end` (`result`,
  `map`, `duration_sec`) and `match_leave` (`reason`, `duration_sec`) when a
  player returns to the menu before the match ends.
- **Landing page** (`site/`): `CS2D_GA_MEASUREMENT_ID` sets the ID for
  `npm run build:site`, and the Pages workflow reads it from the repository
  variable of the same name. Unset or empty uses the default, `off` disables
  it and the footer says the page uses no analytics. Once a visitor opts in it
  sends `page_view` and `play_click` (`location`) for the "Play now" links,
  and passes the GA client ID on to the game's domain.

### Server limits

The server caps what one client can use. Each cap has an env override:

| Limit | Default | Env var |
| --- | --- | --- |
| Live rooms (`POST /rooms` gets `503` when full) | 50 | `CS2D_MAX_ROOMS` |
| Room creations per IP: burst / sustained per minute (`429` when over) | 10 / 6 | `CS2D_CREATE_BURST`, `CS2D_CREATE_PER_MIN` |
| Live rooms per IP that no human has joined yet (`429` when over; 0 = no cap) | 3 | `CS2D_MAX_IDLE_ROOMS_PER_IP` |
| Time before a room no human has joined is closed, in ms (0 = use the 60 s grace for joined rooms) | 20000 | `CS2D_EMPTY_ROOM_GRACE_MS` |
| Players per room, bots included (join closes with code `4003`) | 10 | none |
| Per-connection messages: inputs 120/s (burst 60), chat 3/s (burst 5), the rest 10/s | | none |
| Open websockets per IP (the upgrade gets `429` when over) | 8 | `CS2D_MAX_CONNS_PER_IP` |
| Heartbeat ping interval in ms; a socket that misses one pong is dropped | 10000 | `CS2D_HEARTBEAT_MS` |
| Time to send `join` after connecting, in ms (closes with code `4008`) | 10000 | `CS2D_JOIN_TIMEOUT_MS` |
| Send queue size in bytes above which snapshots are skipped | 262144 | `CS2D_SEND_BUFFER_BYTES` |
| Time over that queue size before the socket is dropped, in ms | 5000 | `CS2D_SEND_BUFFER_KICK_MS` |
| Live rounds a player may stay alive with no input change before being kicked (closes with code `4009`) | 2 | `CS2D_AFK_ROUNDS` |

Setting any of the last six to 0 turns it off.

`x-forwarded-for` is read only when `CS2D_TRUSTED_PROXY_HOPS` is above 0. It defaults to 1 on Render (which sets `RENDER`) and 0 elsewhere.

## Controls

| Key | Action |
| --- | --- |
| WASD | Move |
| Shift | Walk (quieter, no movement inaccuracy) |
| Mouse | Aim / hold to fire |
| R | Reload |
| E | Use (plant / defuse / pick up dropped weapon — walking over one also picks it up if the slot is free) |
| G | Drop the held gun |
| 1 / 2 / 3 / 4 | Primary / secondary / knife / grenade |
| B | Buy menu (freezetime or first 20s of a round, inside your buy zone) |
| M | Mute sound (remembered between visits) |
| - / = | Volume down / up (remembered between visits) |
| Tab (hold) | Scoreboard |
| Space | Cycle spectate target after death |
| [ / ] | Join T / CT (lobby only, before the match starts) |
| Enter | Chat |
| Esc | Pause panel: resume or leave the match |

Buy extras: **Kevlar** ($650) absorbs damage, **Helmet** ($350, requires
kevlar) makes that armor absorb 15% more, and CTs can buy a **Defuse Kit**
($400, halves defuse time).

## Testing

```bash
npm test                    # shared, server and client unit tests
npm run typecheck           # tsc over src and tests in all packages
npm run test:integration    # round, bot-vs-bot (every map) and malformed-input e2e tests
npm run test:smoke          # after npm run build: server serves the built client
npm run test:site           # landing page build
```

## Architecture

- `packages/shared` — pure-TS deterministic simulation (movement, combat,
  economy, round/match rules, grenades, map format) and the wire protocol.
  Both the server (authoritative) and client (prediction) run this same code.
- `packages/server` — Node + `ws`. A `RoomManager` hosts many concurrent
  `Room` instances (one per match), each ticking at 60Hz and broadcasting
  snapshots at 30Hz. Bots are regular players (`ws: null`) driven by a
  server-side FSM through the exact same input path a network client uses.
- `packages/client` — Phaser 3 scenes (Boot/Game/Hud) plus an HTML menu
  overlay for room list/create/join and chat (more reliable text input than
  a Phaser text field). Client-side prediction + reconciliation for the
  local player, snapshot interpolation for everyone else, and a visibility-
  polygon fog of war so the top-down camera doesn't reveal enemies through
  walls.

## Extending

- **New maps**: add a `MapDef` under `packages/shared/src/map/` (see
  `dust2.ts` for the carve-based authoring pattern) and register it in
  `registry.ts`. The client tilemap and server collision both derive from
  the same grid automatically.
- **New weapons/grenades**: add an entry to `weapons.data.ts` /
  `grenades.data.ts` — price, damage, and stats are data, not code.

## Credits

- Player and effect sprites in `packages/client/public/assets/` come from
  Kenney's [Top-down Shooter](https://kenney.nl/assets/top-down-shooter) and
  [Particle Pack](https://kenney.nl/assets/particle-pack), released under
  [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). The MIT
  licence does not cover them. `LICENSE.txt` in that folder lists each file.
- The agent skills in `.agents/skills/` come from
  [render-oss/skills](https://github.com/render-oss/skills) (MIT, by Render).
  `skills-lock.json` pins their sources.
