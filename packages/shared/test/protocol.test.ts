import { describe, expect, it } from 'vitest';
import { BTN, MAX_CHAT_LEN, MAX_NAME_LEN, parseClientMsg, validateClientMsg, validateServerMsg } from '../src/index.js';

describe('validateClientMsg', () => {
  it('rejects non-objects and unknown types', () => {
    for (const v of [null, undefined, 5, 'x', [], [{ t: 'ping', t0: 1 }], {}, { t: 'nope' }, { t: 5 }]) {
      expect(validateClientMsg(v)).toBeNull();
    }
  });

  describe('join', () => {
    it('accepts a name with and without a team', () => {
      expect(validateClientMsg({ t: 'join', name: 'a' })).toEqual({ t: 'join', name: 'a' });
      expect(validateClientMsg({ t: 'join', name: '', team: 'CT' })).toEqual({ t: 'join', name: '', team: 'CT' });
    });
    it('rejects a missing, non-string or oversized name and a bad team', () => {
      expect(validateClientMsg({ t: 'join' })).toBeNull();
      expect(validateClientMsg({ t: 'join', name: 5 })).toBeNull();
      expect(validateClientMsg({ t: 'join', name: {} })).toBeNull();
      expect(validateClientMsg({ t: 'join', name: 'x'.repeat(MAX_NAME_LEN + 1) })).toBeNull();
      expect(validateClientMsg({ t: 'join', name: 'a', team: 'X' })).toBeNull();
      expect(validateClientMsg({ t: 'join', name: 'a', team: null })).toBeNull();
    });
    it('keeps an integer protocol version and rejects any other pv', () => {
      expect(validateClientMsg({ t: 'join', name: 'a', pv: 2 })).toEqual({ t: 'join', name: 'a', pv: 2 });
      for (const pv of [1.5, '1', null, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        expect(validateClientMsg({ t: 'join', name: 'a', pv })).toBeNull();
      }
    });
  });

  describe('input', () => {
    const base = { t: 'i', s: 1, b: BTN.UP | BTN.ATTACK, a: 1.5 };
    it('accepts a full input and strips unknown fields', () => {
      expect(validateClientMsg({ ...base, w: 4, k: 100, extra: 'x' })).toEqual({ ...base, w: 4, k: 100 });
      expect(validateClientMsg(base)).toEqual(base);
    });
    it('rejects non-finite or non-number s, a, k', () => {
      expect(validateClientMsg({ ...base, s: '1' })).toBeNull();
      expect(validateClientMsg({ ...base, s: NaN })).toBeNull();
      expect(validateClientMsg({ ...base, a: undefined })).toBeNull();
      expect(validateClientMsg({ ...base, a: Infinity })).toBeNull();
      expect(validateClientMsg({ ...base, k: 'x' })).toBeNull();
      expect(validateClientMsg({ ...base, k: null })).toBeNull();
    });
    it('rejects a bad button mask', () => {
      expect(validateClientMsg({ ...base, b: '1' })).toBeNull();
      expect(validateClientMsg({ ...base, b: 1.5 })).toBeNull();
      expect(validateClientMsg({ ...base, b: -1 })).toBeNull();
      expect(validateClientMsg({ ...base, b: 1 << 20 })).toBeNull();
    });
    it('keeps an optional spectate target and rejects a non-integer or negative one', () => {
      expect(validateClientMsg({ ...base, sp: 3 })).toEqual({ ...base, sp: 3 });
      expect(validateClientMsg({ ...base, sp: 0 })).toEqual({ ...base, sp: 0 });
      expect(validateClientMsg(base)).not.toHaveProperty('sp');
      for (const sp of ['3', 1.5, -1, null, NaN]) expect(validateClientMsg({ ...base, sp })).toBeNull();
    });
    it('keeps sp through parseClientMsg on a raw JSON input', () => {
      expect(parseClientMsg(JSON.stringify({ ...base, sp: 7 }))).toEqual({ ...base, sp: 7 });
    });
    it('rejects a slot outside the integers 1..4', () => {
      for (const w of ['x', 1.5, 0, 5, -1, null]) expect(validateClientMsg({ ...base, w })).toBeNull();
      for (const w of [1, 2, 3, 4]) expect(validateClientMsg({ ...base, w })).toMatchObject({ w });
    });
  });

  describe('buy', () => {
    it('accepts a string item', () => {
      expect(validateClientMsg({ t: 'buy', item: 'ak47' })).toEqual({ t: 'buy', item: 'ak47' });
    });
    it('rejects a missing, non-string or oversized item', () => {
      expect(validateClientMsg({ t: 'buy' })).toBeNull();
      expect(validateClientMsg({ t: 'buy', item: 7 })).toBeNull();
      expect(validateClientMsg({ t: 'buy', item: 'x'.repeat(100) })).toBeNull();
    });
  });

  describe('bots', () => {
    it('accepts optional perTeam and difficulty', () => {
      expect(validateClientMsg({ t: 'bots' })).toEqual({ t: 'bots' });
      expect(validateClientMsg({ t: 'bots', perTeam: 3, difficulty: 'hard' })).toEqual({ t: 'bots', perTeam: 3, difficulty: 'hard' });
    });
    it('rejects a bad perTeam or difficulty', () => {
      expect(validateClientMsg({ t: 'bots', perTeam: '3' })).toBeNull();
      expect(validateClientMsg({ t: 'bots', perTeam: NaN })).toBeNull();
      expect(validateClientMsg({ t: 'bots', difficulty: 'insane' })).toBeNull();
      expect(validateClientMsg({ t: 'bots', difficulty: 1 })).toBeNull();
    });
  });

  describe('team', () => {
    it('accepts T and CT only', () => {
      expect(validateClientMsg({ t: 'team', team: 'T' })).toEqual({ t: 'team', team: 'T' });
      expect(validateClientMsg({ t: 'team', team: 'CT' })).toEqual({ t: 'team', team: 'CT' });
      expect(validateClientMsg({ t: 'team' })).toBeNull();
      expect(validateClientMsg({ t: 'team', team: 'ct' })).toBeNull();
    });
  });

  describe('chat', () => {
    it('accepts a string and rejects other types or oversized text', () => {
      expect(validateClientMsg({ t: 'chat', text: 'hi' })).toEqual({ t: 'chat', text: 'hi' });
      expect(validateClientMsg({ t: 'chat', text: 5 })).toBeNull();
      expect(validateClientMsg({ t: 'chat' })).toBeNull();
      expect(validateClientMsg({ t: 'chat', text: 'x'.repeat(MAX_CHAT_LEN + 1) })).toBeNull();
    });
  });

  describe('ping', () => {
    it('needs a finite t0', () => {
      expect(validateClientMsg({ t: 'ping', t0: 12 })).toEqual({ t: 'ping', t0: 12 });
      expect(validateClientMsg({ t: 'ping' })).toBeNull();
      expect(validateClientMsg({ t: 'ping', t0: '1' })).toBeNull();
      expect(validateClientMsg({ t: 'ping', t0: Infinity })).toBeNull();
    });
  });
});

describe('parseClientMsg', () => {
  it('parses a valid frame', () => {
    expect(parseClientMsg('{"t":"ping","t0":1}')).toEqual({ t: 'ping', t0: 1 });
  });
  it('returns null for bad JSON or a bad shape', () => {
    expect(parseClientMsg('not json')).toBeNull();
    expect(parseClientMsg('')).toBeNull();
    expect(parseClientMsg('null')).toBeNull();
    expect(parseClientMsg('{"t":"join"}')).toBeNull();
  });
});

describe('validateServerMsg', () => {
  const me = { ammo: 30, reserve: 90, armor: 0, money: 800, slot: 1, weapon: 'ak47', reload: 0 };
  const snap = { t: 's', k: 8, a: 3, p: [[1, 10, 20, 0.5, 100, 1, 'ak47']] };

  it('returns the message itself for valid shapes, keeping omitted fields omitted', () => {
    const full = {
      ...snap,
      m: { ph: 'live', end: 10, rn: 1, st: 0, sct: 0, bomb: [1, 2, 1], prog: 0.5, bt: 1 },
      g: [[1, 'glock', 3, 4]],
      n: [[2, 'he', 5, 6]],
      z: [[3, 'smoke', 1, 2, 90, 60]],
      me: { ...me, pw: 'ak47', sw: 'glock', cd: 2, nades: ['he'], blind: 0, bomb: 1, kit: 1, helm: 1, buy: 1 },
      ev: [{ e: 'swap' }],
    };
    for (const v of [
      snap,
      full,
      { t: 'welcome', id: 1, map: 'dust2', tick: 0 },
      { t: 'welcome', id: 1, map: 'dust2', tick: 0, pv: 1, rt: 'tok' },
      { t: 'roster', players: [{ id: 1, name: 'a', team: 'T', k: 0, d: 0, bot: 1 }] },
      { t: 'chat', from: 'a', team: null, text: 'hi' },
      { t: 'chat', from: 'a', team: 'CT', text: 'hi' },
      { t: 'pong', t0: 5 },
    ]) {
      expect(validateServerMsg(v)).toBe(v);
    }
  });

  it('rejects non-objects and unknown types', () => {
    for (const v of [null, undefined, 1, 'x', [], {}, { t: 'mystery' }]) expect(validateServerMsg(v)).toBeNull();
  });

  it('rejects a snapshot missing a required field', () => {
    expect(validateServerMsg({ t: 's', a: 3, p: [] })).toBeNull();
    expect(validateServerMsg({ t: 's', k: 8, p: [] })).toBeNull();
    expect(validateServerMsg({ t: 's', k: 8, a: 3 })).toBeNull();
    expect(validateServerMsg({ ...snap, k: '8' })).toBeNull();
  });

  it('rejects a collection that is not an array', () => {
    for (const key of ['p', 'g', 'n', 'z', 'ev']) {
      expect(validateServerMsg({ ...snap, [key]: {} })).toBeNull();
      expect(validateServerMsg({ ...snap, [key]: null })).toBeNull();
    }
  });

  it('checks player tuple fields: numbers, then a weapon id string', () => {
    expect(validateServerMsg({ ...snap, p: [[1, '10', 20, 0, 100, 1, 'ak47']] })).toBeNull();
    expect(validateServerMsg({ ...snap, p: [[1, 10, 20, 0, 100, 1, { toString: null }]] })).toBeNull();
    expect(validateServerMsg({ ...snap, p: [[1, 10, 20]] })).toBeNull();
    expect(validateServerMsg({ ...snap, p: [null] })).toBeNull();
  });

  it('checks ground item, grenade and zone tuples', () => {
    expect(validateServerMsg({ ...snap, g: [[1, 5, 3, 4]] })).toBeNull();
    expect(validateServerMsg({ ...snap, g: [[1, 'glock', 'x', 4]] })).toBeNull();
    expect(validateServerMsg({ ...snap, n: [[2, 'he', 5]] })).toBeNull();
    expect(validateServerMsg({ ...snap, z: [[3, 'smoke', 1, 2, 90]] })).toBeNull();
    expect(validateServerMsg({ ...snap, z: [[3, 'smoke', 1, 2, 90, '60']] })).toBeNull();
  });

  it('checks the private self state, including weapon ids', () => {
    expect(validateServerMsg({ ...snap, me: { ...me, pw: { toString: null } } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, sw: 5 } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, weapon: null } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, money: '800' } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, nades: 'he' } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, nades: [1] } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: { ...me, cd: 'x' } })).toBeNull();
    expect(validateServerMsg({ ...snap, me: [] })).toBeNull();
  });

  it('checks the match state', () => {
    const m = { ph: 'live', end: 10, rn: 1, st: 0, sct: 0 };
    expect(validateServerMsg({ ...snap, m: { ...m, ph: 3 } })).toBeNull();
    expect(validateServerMsg({ ...snap, m: { ...m, end: '10' } })).toBeNull();
    expect(validateServerMsg({ ...snap, m: { ...m, bomb: [1, 2] } })).toBeNull();
    expect(validateServerMsg({ ...snap, m: { ...m, prog: 'half' } })).toBeNull();
    expect(validateServerMsg({ ...snap, m: 'live' })).toBeNull();
  });

  it('checks that each event is an object with a string kind', () => {
    expect(validateServerMsg({ ...snap, ev: [null] })).toBeNull();
    expect(validateServerMsg({ ...snap, ev: [{ e: 5 }] })).toBeNull();
  });

  it('checks the other message types', () => {
    expect(validateServerMsg({ t: 'welcome', id: '1', map: 'dust2', tick: 0 })).toBeNull();
    expect(validateServerMsg({ t: 'welcome', id: 1, map: 2, tick: 0 })).toBeNull();
    expect(validateServerMsg({ t: 'welcome', id: 1, map: 'dust2', tick: 0, rt: 5 })).toBeNull();
    expect(validateServerMsg({ t: 'roster', players: {} })).toBeNull();
    expect(validateServerMsg({ t: 'roster', players: [{ id: 1, name: 'a', team: 'X', k: 0, d: 0 }] })).toBeNull();
    expect(validateServerMsg({ t: 'roster', players: [{ id: 1, name: 5, team: 'T', k: 0, d: 0 }] })).toBeNull();
    expect(validateServerMsg({ t: 'chat', from: 'a', team: 'X', text: 'hi' })).toBeNull();
    expect(validateServerMsg({ t: 'chat', from: 'a', team: null, text: {} })).toBeNull();
    expect(validateServerMsg({ t: 'pong', t0: '5' })).toBeNull();
  });
});
