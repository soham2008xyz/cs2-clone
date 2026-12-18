// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listRooms = vi.fn();
const createRoom = vi.fn();
class CreateRoomError extends Error {
  constructor(readonly status: number) {
    super(`create room failed: ${status}`);
  }
}
vi.mock('../src/net/api.js', () => ({ CreateRoomError, listRooms: (...a: unknown[]) => listRooms(...a), createRoom }));

const unlockAudio = vi.fn();
vi.mock('../src/audio/synth.js', () => ({ unlockAudio: () => unlockAudio() }));

const { initMenu, resumeMenu } = await import('../src/menu.js');

const IDS = ['menu-name', 'menu-difficulty', 'menu-map', 'menu-backfill', 'menu-join-code'];

beforeEach(() => {
  vi.useFakeTimers();
  createRoom.mockReset();
  listRooms.mockReset().mockResolvedValue({ rooms: [] });
  document.body.innerHTML =
    IDS.map((id) => `<input id="${id}" />`).join('') +
    '<button id="menu-quickplay"></button><button id="menu-create"></button><button id="menu-join"></button>' +
    '<div id="menu-rooms"></div><div id="menu-error"></div>';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('menu room list refresh', () => {
  it('keeps polling after a match: resumeMenu refreshes at once and restarts the interval', async () => {
    // 3 s poll
    initMenu(() => {});
    expect(listRooms).toHaveBeenCalledTimes(1);

    // enter a room (join) stops the interval
    (document.getElementById('menu-join-code') as HTMLInputElement).value = 'ABCD';
    document.getElementById('menu-join')!.click();
    listRooms.mockClear();
    await vi.advanceTimersByTimeAsync(9000);
    expect(listRooms).not.toHaveBeenCalled();

    resumeMenu('room not found');
    expect(listRooms).toHaveBeenCalledTimes(1);
    expect(document.getElementById('menu-error')!.textContent).toBe('room not found');
    await vi.advanceTimersByTimeAsync(6000);
    expect(listRooms).toHaveBeenCalledTimes(3);
  });

  it('does not stack intervals when resumed twice', async () => {
    initMenu(() => {});
    resumeMenu();
    resumeMenu();
    listRooms.mockClear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(listRooms).toHaveBeenCalledTimes(1);
  });
});

describe('menu capacity handling', () => {
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it('shows a full room as disabled "Full"', async () => {
    listRooms.mockResolvedValue({
      rooms: [
        { code: 'AAAA', map: 'dust2', players: 10, phase: 'live', full: true },
        { code: 'BBBB', map: 'dust2', players: 3, phase: 'live', full: false },
      ],
    });
    initMenu(() => {});
    await flush();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('#menu-rooms button')];
    expect(buttons.map((b) => [b.textContent, b.disabled])).toEqual([
      ['Full', true],
      ['Join', false],
    ]);
    expect(document.getElementById('menu-rooms')!.textContent).toContain('10/10');
  });

  it('derives "full" from the player count when the server omits it', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'AAAA', map: 'dust2', players: 10, phase: 'live' }] });
    initMenu(() => {});
    await flush();
    expect(document.querySelector<HTMLButtonElement>('#menu-rooms button')!.disabled).toBe(true);
  });

  it.each([
    [429, 'creating rooms too fast'],
    [503, 'server is full'],
  ])('explains a %i from room creation', async (status, text) => {
    createRoom.mockRejectedValue(new CreateRoomError(status));
    initMenu(() => {});
    document.getElementById('menu-create')!.click();
    await flush();
    expect(document.getElementById('menu-error')!.textContent).toContain(text);
  });

  it('explains a 503 on quick play too', async () => {
    createRoom.mockRejectedValue(new CreateRoomError(503));
    initMenu(() => {});
    document.getElementById('menu-quickplay')!.click();
    await flush();
    expect(document.getElementById('menu-error')!.textContent).toContain('server is full');
  });

  it('keeps the generic message for other create failures', async () => {
    createRoom.mockRejectedValue(new Error('network down'));
    initMenu(() => {});
    document.getElementById('menu-create')!.click();
    await flush();
    expect(document.getElementById('menu-error')!.textContent).toContain('is the server running');
  });
});

describe('menu entry points', () => {
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;

  it('quick play creates a dust2 room with backfill bots and enters it with the chosen difficulty', async () => {
    createRoom.mockResolvedValue({ code: 'QUIK', map: 'dust2' });
    const onStart = vi.fn();
    initMenu(onStart);
    input('menu-name').value = 'Ann';
    input('menu-difficulty').value = 'hard';
    document.getElementById('menu-quickplay')!.click();
    await flush();
    expect(createRoom).toHaveBeenCalledWith('dust2', true, 'hard');
    expect(onStart).toHaveBeenCalledTimes(1);
    const { session } = await import('../src/session.js');
    expect(session).toMatchObject({ name: 'Ann', roomCode: 'QUIK', map: 'dust2', botsRequested: { perTeam: 5, difficulty: 'hard' } });
    expect(session.entry).toBe('quick_match'); // reported by GameScene once the server admits us
  });

  it('quick play falls back to a generic message for non-capacity failures', async () => {
    createRoom.mockRejectedValue(new Error('boom'));
    initMenu(() => {});
    document.getElementById('menu-quickplay')!.click();
    await flush();
    expect(document.getElementById('menu-error')!.textContent).toBe('could not create a match — is the server running?');
  });

  it('create passes the chosen map, backfill flag and difficulty', async () => {
    createRoom.mockResolvedValue({ code: 'ROOM', map: 'testarena' });
    const onStart = vi.fn();
    initMenu(onStart);
    const backfill = document.getElementById('menu-backfill') as HTMLInputElement;
    backfill.type = 'checkbox';
    backfill.checked = true;
    input('menu-map').value = 'testarena';
    document.getElementById('menu-create')!.click();
    await flush();
    expect(createRoom).toHaveBeenCalledWith('testarena', true, '');
    expect(onStart).toHaveBeenCalled();
    const { session } = await import('../src/session.js');
    expect(session.entry).toBe('create_room');
  });

  it('refuses to join without a room code', () => {
    const onStart = vi.fn();
    initMenu(onStart);
    input('menu-join-code').value = '   ';
    document.getElementById('menu-join')!.click();
    expect(document.getElementById('menu-error')!.textContent).toBe('enter a room code');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('pressing Enter in the code box joins, normalising the code and using the listed map', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'ABCD', map: 'testarena', players: 1, phase: 'waiting', full: false }] });
    const onStart = vi.fn();
    initMenu(onStart);
    await flush();
    const code = input('menu-join-code');
    code.value = 'abcd';
    code.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(onStart).not.toHaveBeenCalled();
    code.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(onStart).toHaveBeenCalledTimes(1);
    const { session } = await import('../src/session.js');
    expect(session).toMatchObject({ roomCode: 'ABCD', map: 'testarena' });
    expect(session.entry).toBe('join_code');
  });

  it('names an anonymous player', () => {
    initMenu(() => {});
    input('menu-name').value = '   ';
    input('menu-join-code').value = 'WXYZ';
    document.getElementById('menu-join')!.click();
    return import('../src/session.js').then(({ session }) => expect(session.name).toMatch(/^Player\d{1,3}$/));
  });

  it('reports an unreachable server in the room list', async () => {
    listRooms.mockRejectedValue(new Error('down'));
    initMenu(() => {});
    await flush();
    expect(document.getElementById('menu-error')!.textContent).toMatch(/cannot reach server/);
  });
});

describe('menu double-click guard (#133)', () => {
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it.each(['menu-quickplay', 'menu-create'])('two clicks on %s before the fetch resolves make one room and one start', async (id) => {
    const pending = deferred<{ code: string; map: string }>();
    createRoom.mockReturnValue(pending.promise);
    const onStart = vi.fn();
    initMenu(onStart);
    button(id).click();
    button(id).click();
    expect(createRoom).toHaveBeenCalledTimes(1);
    pending.resolve({ code: 'ONCE', map: 'dust2' });
    await flush();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('blocks the other create button while a create is in flight', async () => {
    const pending = deferred<{ code: string; map: string }>();
    createRoom.mockReturnValue(pending.promise);
    const onStart = vi.fn();
    initMenu(onStart);
    button('menu-quickplay').click();
    button('menu-create').click();
    expect(createRoom).toHaveBeenCalledTimes(1);
    pending.resolve({ code: 'ONCE', map: 'dust2' });
    await flush();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('disables the menu buttons while busy and re-enables them after a failure', async () => {
    const pending = deferred<{ code: string; map: string }>();
    createRoom.mockReturnValueOnce(pending.promise);
    initMenu(() => {});
    button('menu-create').click();
    for (const id of ['menu-quickplay', 'menu-create', 'menu-join']) expect(button(id).disabled).toBe(true);
    pending.reject(new Error('down'));
    await flush();
    for (const id of ['menu-quickplay', 'menu-create', 'menu-join']) expect(button(id).disabled).toBe(false);
    // and a retry goes through
    createRoom.mockResolvedValue({ code: 'AGIN', map: 'dust2' });
    button('menu-create').click();
    expect(createRoom).toHaveBeenCalledTimes(2);
  });

  it('two clicks on Join (or Enter + click) start once', () => {
    const onStart = vi.fn();
    initMenu(onStart);
    (document.getElementById('menu-join-code') as HTMLInputElement).value = 'ABCD';
    button('menu-join').click();
    button('menu-join').click();
    document.getElementById('menu-join-code')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('two clicks on a room-list Join start once and leave the button disabled', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'ROOM', map: 'dust2', players: 1, phase: 'live', full: false }] });
    const onStart = vi.fn();
    initMenu(onStart);
    await flush();
    const rowButton = () => document.querySelector<HTMLButtonElement>('#menu-rooms button')!;
    rowButton().click();
    rowButton().click();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(rowButton().disabled).toBe(true);
  });

  it('a create cannot start while a room-list refresh re-renders mid-flight', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'ROOM', map: 'dust2', players: 1, phase: 'live', full: false }] });
    const pending = deferred<{ code: string; map: string }>();
    createRoom.mockReturnValue(pending.promise);
    const onStart = vi.fn();
    initMenu(onStart);
    await flush();
    button('menu-quickplay').click();
    await vi.advanceTimersByTimeAsync(3000); // poll re-renders the list while the create is pending
    const rowButton = document.querySelector<HTMLButtonElement>('#menu-rooms button')!;
    expect(rowButton.disabled).toBe(true);
    rowButton.click();
    expect(onStart).not.toHaveBeenCalled();
    pending.resolve({ code: 'QUIK', map: 'dust2' });
    await flush();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('returning to the menu clears the busy state', async () => {
    createRoom.mockResolvedValue({ code: 'ONE1', map: 'dust2' });
    const onStart = vi.fn();
    initMenu(onStart);
    button('menu-quickplay').click();
    await flush();
    expect(onStart).toHaveBeenCalledTimes(1);
    resumeMenu();
    expect(button('menu-quickplay').disabled).toBe(false);
    button('menu-quickplay').click();
    await flush();
    expect(createRoom).toHaveBeenCalledTimes(2);
    expect(onStart).toHaveBeenCalledTimes(2);
  });

  it('keeps full rooms disabled after the busy state clears', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'FULL', map: 'dust2', players: 10, phase: 'live', full: true }] });
    createRoom.mockRejectedValue(new Error('down'));
    initMenu(() => {});
    await flush();
    button('menu-create').click();
    await flush();
    expect(document.querySelector<HTMLButtonElement>('#menu-rooms button')!.disabled).toBe(true);
  });
});

describe('menu audio unlock', () => {
  it.each(['menu-quickplay', 'menu-create', 'menu-join'])('unlocks audio inside the %s click, before any await', (id) => {
    createRoom.mockReturnValue(new Promise(() => {}));
    (document.getElementById('menu-join-code') as HTMLInputElement).value = 'ABCD';
    initMenu(() => {});
    unlockAudio.mockClear();
    document.getElementById(id)!.click();
    expect(unlockAudio).toHaveBeenCalledTimes(1);
  });

  it('unlocks audio when joining from the room list', async () => {
    listRooms.mockResolvedValue({ rooms: [{ code: 'WXYZ', map: 'dust2', players: 1, phase: 'live' }] });
    initMenu(() => {});
    await vi.advanceTimersByTimeAsync(0);
    unlockAudio.mockClear();
    (document.querySelector('#menu-rooms button') as HTMLButtonElement).click();
    expect(unlockAudio).toHaveBeenCalledTimes(1);
  });
});
