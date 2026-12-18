import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { listMaps, parseClientMsg, PROTOCOL_VERSION, type ClientMsg, type FillBotsMsg, type JoinMsg, type TeamId } from '@cs2d/shared';
import { createRoomResponse } from './createRoom.js';
import { ConnectionLimiter } from './connectionLimits.js';
import { KeyedRateLimiter } from './rateLimit.js';
import { loadLimitsConfig } from './limitsConfig.js';
import { RoomManager } from './roomManager.js';
import { Heartbeat, IpConnectionCounter } from './wsGuards.js';
import { clientIp, parseRequestUrl, rawDataToString, validDifficulty } from './serverUtils.js';
import { serveClient as serveStatic } from './staticFiles.js';

const REAP_INTERVAL_MS = 30000;
const MAX_WS_BYTES = 16 * 1024; // largest valid client message is ~1 KB of chat; ws closes the socket on anything bigger
const MAX_BODY_BYTES = 16 * 1024; // POST /rooms bodies are tiny; reject anything larger

// Built client (vite output) served for any non-API GET — one process runs the whole game.
const DEFAULT_CLIENT_DIST = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../client/dist');

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };

export interface ServerOptions {
  /** Listen port; 0 picks a free one (see `ServerHandle.port`). */
  port?: number;
  /** Environment the config is read from (CS2D_FAST, CS2D_* limits, RENDER). */
  env?: Record<string, string | undefined>;
  /** Directory holding the built client; defaults to packages/client/dist. */
  clientDist?: string;
}

export interface ServerHandle {
  http: Server;
  wss: WebSocketServer;
  manager: RoomManager;
  port: number;
  close(): Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length; // Buffer.length is bytes; body.length on a decoded string would be UTF-16 units
      if (bytes > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function serveClient(clientDist: string, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- clientDist comes from server options, not a request
  if (!existsSync(clientDist)) {
    res.writeHead(200, { 'content-type': 'application/json', ...cors });
    res.end(JSON.stringify({ ok: true, maps: listMaps(), note: 'client not built — run: npm run build' }));
    return Promise.resolve();
  }
  return serveStatic(clientDist, req, res, pathname);
}

/** Starts the http + ws game server and resolves once it is listening. */
export function startServer(options: ServerOptions = {}): Promise<ServerHandle> {
  const env = options.env ?? process.env;
  const clientDist = options.clientDist ?? DEFAULT_CLIENT_DIST;
  const port = options.port ?? Number(env.PORT ?? 8090);
  // CS2D_FAST=1 shrinks round timings for integration tests
  const fastTimings = env.CS2D_FAST === '1' ? { freeze: 1, round: 20, bomb: 4, plant: 0.5, defuse: 1, defuseKit: 0.5, roundEnd: 1, reconnectGrace: 1 } : {};

  const limits = loadLimitsConfig(env);

  const manager = new RoomManager(
    limits.maxRooms,
    { maxBytes: limits.sendBufferBytes, kickMs: limits.sendBufferKickMs },
    { maxIdleRoomsPerIp: limits.maxIdleRoomsPerIp, emptyRoomGraceMs: limits.emptyRoomGraceMs },
    limits.afkRounds,
  );
  const createLimiter = new KeyedRateLimiter(limits.createBurst, limits.createPerMin / 60);
  const reapTimer = setInterval(() => {
    manager.reap();
    createLimiter.prune();
  }, REAP_INTERVAL_MS);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = parseRequestUrl(req.url);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (url.pathname === '/rooms' && req.method === 'GET') {
      const body = JSON.stringify({ maps: listMaps(), rooms: manager.list() }); // before the headers, so a throw can still answer 500
      res.writeHead(200, { 'content-type': 'application/json', ...cors });
      res.end(body);
      return;
    }

    if (url.pathname === '/rooms' && req.method === 'POST') {
      const result = await createRoomResponse({
        ip: clientIp(req, limits.trustedProxyHops),
        manager,
        limiter: createLimiter,
        timings: fastTimings,
        readBody: () => readJsonBody(req),
      });
      res.writeHead(result.status, { 'content-type': 'application/json', ...result.headers, ...cors });
      res.end(JSON.stringify(result.body));
      return;
    }

    await serveClient(clientDist, req, res, url.pathname);
  };

  const http = createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      // a failed request must not become an unhandled rejection that ends the process
      console.warn(`[http] request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (res.headersSent) {
        res.destroy(); // a 200 is already on its way: cut it off rather than end it as if complete
        return;
      }
      res.writeHead(500, cors);
      res.end();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_BYTES });
  const heartbeat = new Heartbeat(() => wss.clients, limits.heartbeatMs);
  const ipConns = new IpConnectionCounter(limits.maxConnsPerIp);

  // Count sockets per address before the handshake; the raw socket's close frees the slot on every path.
  http.on('upgrade', (req, socket, head) => {
    const ip = clientIp(req, limits.trustedProxyHops);
    if (!ipConns.tryAcquire(ip)) {
      socket.on('error', () => socket.destroy());
      // end() only half-closes; destroy once flushed so a client that keeps its side open cannot hold the socket
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
      return;
    }
    socket.once('close', () => {
      ipConns.release(ip);
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket, req) => {
    // Register first: a protocol error (bad frame, oversized payload) must close this socket, not crash the process.
    ws.on('error', (err) => {
      console.warn(`[ws] socket error: ${err.message}`);
      ws.terminate();
    });
    heartbeat.track(ws);

    const code = parseRequestUrl(req.url).searchParams.get('room') ?? '';
    const entry = manager.get(code);
    if (!entry) {
      ws.close(4004, 'room not found');
      return;
    }
    const { room, meta } = entry;
    let playerId: number | null = null;
    let playerTeam: TeamId | null = null;
    const joinTimer =
      limits.joinTimeoutMs > 0
        ? setTimeout(() => {
            if (playerId === null) ws.close(4008, 'join timeout');
          }, limits.joinTimeoutMs)
        : undefined;

    /** A valid `rt` reclaims a held slot; otherwise this is a fresh player (if there is room). */
    const join = (msg: JoinMsg): void => {
      // Refuse before touching the room: a client that would leave on `welcome` must not take a slot or a bot's place.
      if ((msg.pv ?? 1) !== PROTOCOL_VERSION) {
        ws.close(4010, 'protocol mismatch');
        return;
      }
      const resumed = msg.rt ? room.resumePlayer(ws, msg.rt) : null;
      if (resumed) {
        playerId = resumed.id;
        playerTeam = resumed.team;
        clearTimeout(joinTimer);
        console.log(`[room ${meta.code}] ${resumed.name} resumed as ${resumed.team} (#${resumed.id})`);
        return;
      }
      if (!room.hasHumanSlot) {
        ws.close(4003, 'room full');
        return;
      }
      const p = room.addHuman(ws, msg.name, msg.team); // takes a bot's slot when only bots fill the room
      playerId = p.id;
      playerTeam = p.team;
      clearTimeout(joinTimer);
      console.log(`[room ${meta.code}] ${p.name} joined as ${p.team} (#${p.id}), ${room.players.size} online`);
    };

    /** Bots may only be added before the match starts; the count per team is clamped to 1..5. */
    const fillBots = (msg: FillBotsMsg): void => {
      if (room.phase !== 'waiting') return;
      room.fillBots(Math.min(5, Math.max(1, msg.perTeam ?? 5)), validDifficulty(msg.difficulty));
    };

    /** A message from a player who has joined; a second join is ignored. */
    const handleJoined = (id: number, msg: ClientMsg): void => {
      switch (msg.t) {
        case 'i':
          room.handleInput(id, msg);
          break;
        case 'buy':
          room.handleBuy(id, msg.item);
          break;
        case 'bots':
          fillBots(msg);
          break;
        case 'team':
          room.setTeam(id, msg.team);
          playerTeam = room.players.get(id)?.team ?? playerTeam; // setTeam may reject (wrong phase/team) — trust the room, not the wire
          break;
        case 'chat':
          room.broadcastChat(room.players.get(id)?.name ?? 'Player', playerTeam, msg.text);
          break;
        case 'ping':
          ws.send(JSON.stringify({ t: 'pong', t0: msg.t0 }));
          break;
      }
    };

    const dispatch = (msg: ClientMsg): void => {
      if (playerId !== null) handleJoined(playerId, msg);
      else if (msg.t === 'join') join(msg); // must join before anything else
    };

    const limiter = new ConnectionLimiter(Date.now());

    ws.on('message', (raw) => {
      const msg = parseClientMsg(rawDataToString(raw));
      const verdict = limiter.check(msg, Date.now()); // malformed frames count too
      if (verdict === 'kick') {
        ws.close(1008, 'rate limit exceeded');
        return;
      }
      if (verdict === 'drop' || !msg) return; // drop over-budget and malformed messages
      try {
        dispatch(msg);
      } catch (err) {
        console.error(`[room ${meta.code}] message handler failed:`, err);
      }
    });

    ws.on('close', () => {
      clearTimeout(joinTimer);
      if (playerId !== null) {
        // mid-match the slot is held for a resume; bot backfill runs when it expires (RoomManager)
        room.disconnectPlayer(playerId, ws);
        console.log(`[room ${meta.code}] #${playerId} disconnected, ${room.players.size} in room`);
      }
    });
  });

  const close = (): Promise<void> => {
    clearInterval(reapTimer);
    heartbeat.stop();
    for (const code of manager.codes()) manager.get(code)?.room.stop();
    for (const client of wss.clients) client.terminate();
    return new Promise((resolveClose) => {
      wss.close(() => {
        http.close(() => {
          resolveClose();
        });
        http.closeAllConnections();
      });
    });
  };

  return new Promise((resolveStart, rejectStart) => {
    // ws re-emits the http server's errors on `wss`; handle both while binding so a taken port rejects instead of crashing
    const onStartError = (err: Error): void => {
      clearInterval(reapTimer);
      heartbeat.stop();
      rejectStart(err);
    };
    http.once('error', onStartError);
    wss.once('error', onStartError);
    http.listen(port, () => {
      http.off('error', onStartError);
      wss.off('error', onStartError);
      resolveStart({ http, wss, manager, port: (http.address() as AddressInfo).port, close });
    });
  });
}
