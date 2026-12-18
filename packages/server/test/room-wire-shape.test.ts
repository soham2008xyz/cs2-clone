import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { validateServerMsg } from '@cs2d/shared';
import { Room } from '../src/room.js';

const FAST = { freeze: 0.05, round: 10, bomb: 3, plant: 0.1, defuse: 0.2, defuseKit: 0.1, roundEnd: 0.1 };

/** Every frame the server sends must pass the client's shape check, or the client drops it. */
describe('server messages pass validateServerMsg', () => {
  it('holds for a bot match: welcome, snapshots, roster and chat', () => {
    const sent: unknown[] = [];
    const ws = { send: (raw: string) => sent.push(JSON.parse(raw)) } as unknown as WebSocket;
    const room = new Room('dust2', FAST);
    room.addPlayer(ws, 'watcher', 'T');
    room.fillBots(5, 'hard');
    room.broadcastChat('watcher', 'T', 'gl');
    room.broadcastChat('server', null, 'hi');
    const step = (room as unknown as { step(): void }).step.bind(room);
    for (let i = 0; i < 3000; i++) step();

    const bad = sent.filter((m) => validateServerMsg(m) === null);
    expect(bad.slice(0, 3)).toEqual([]);
    const kinds = new Set(sent.map((m) => (m as { t: string }).t));
    expect(kinds).toEqual(new Set(['welcome', 's', 'roster', 'chat']));
    // the optional parts showed up, so the check covered them too
    const snaps = sent.filter((m) => (m as { t: string }).t === 's') as Array<Record<string, unknown[] | undefined>>;
    for (const key of ['m', 'me', 'ev', 'g']) expect(snaps.some((m) => m[key] !== undefined), key).toBe(true);
    expect(snaps.some((m) => (m.ev ?? []).length > 0)).toBe(true);
  });
});
