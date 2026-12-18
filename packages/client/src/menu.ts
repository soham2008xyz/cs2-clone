import { MAX_PLAYERS_PER_ROOM, mapDisplayName } from '@cs2d/shared';
import { CreateRoomError, createRoom, listRooms, type RoomListing } from './net/api.js';
import { session } from './session.js';
import { unlockAudio } from './audio/synth.js';
import type { MatchStartMethod } from './analytics.js';

const ROOM_LIST_REFRESH_MS = 3000;

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function playerName(): string {
  const raw = el<HTMLInputElement>('menu-name').value.trim();
  return raw || `Player${Math.floor(Math.random() * 1000)}`; // NOSONAR - non-cryptographic: cosmetic default guest name
}

function setErrorText(msg: string): void {
  el('menu-error').textContent = msg;
}

/** Player-facing text for a failed create request; 429/503 come from the server's caps. */
function createFailureMessage(err: unknown, fallback: string): string {
  if (err instanceof CreateRoomError) {
    if (err.status === 429) return 'creating rooms too fast — wait a moment and try again';
    if (err.status === 503) return 'server is full — join an open room or try again later';
  }
  return fallback;
}

const ACTION_BUTTON_IDS = ['menu-quickplay', 'menu-create', 'menu-join'];

/** Text for a room row's label; also the part of the row a refresh may change. */
function roomLabel(r: RoomListing): string {
  return `${r.code}  ·  ${r.map}  ·  ${r.players}/${MAX_PLAYERS_PER_ROOM}  ·  ${r.phase}`;
}

/** One room's row in the list, with the parts a refresh updates. */
interface RoomRow {
  row: HTMLDivElement;
  label: HTMLSpanElement;
  btn: HTMLButtonElement;
}

function createRoomRow(): RoomRow {
  const row = document.createElement('div');
  row.className = 'room-row';
  const label = document.createElement('span');
  const btn = document.createElement('button');
  row.append(label, btn);
  return { row, label, btn };
}

/**
 * Brings the room list in line with `rooms`, reusing each room's row from `rowsByCode` so a refresh
 * does not steal focus from a Join button or drop a click that spans it (#147).
 */
function renderRooms(
  rooms: RoomListing[],
  rowsByCode: Map<string, RoomRow>,
  // eslint-disable-next-line no-unused-vars -- `code` and `map` name the callback's parameters in its type; core no-unused-vars misreads them
  onJoin: (code: string, map: string) => void,
  busy: boolean,
): void {
  const container = el('menu-rooms');
  if (rooms.length === 0) {
    rowsByCode.clear();
    if (!document.getElementById('menu-rooms-empty')) {
      const empty = document.createElement('div');
      empty.id = 'menu-rooms-empty';
      empty.textContent = 'No open rooms — create one!';
      container.replaceChildren(empty);
    }
    return;
  }
  const listed = new Set(rooms.map((r) => r.code));
  for (const code of rowsByCode.keys()) if (!listed.has(code)) rowsByCode.delete(code);
  const rows = rooms.map((r) => {
    let parts = rowsByCode.get(r.code);
    if (!parts) {
      parts = createRoomRow();
      rowsByCode.set(r.code, parts);
    }
    const { row, label, btn } = parts;
    const text = roomLabel(r);
    if (label.textContent !== text) label.textContent = text;
    const full = r.full ?? r.players >= MAX_PLAYERS_PER_ROOM;
    const btnText = full ? 'Full' : 'Join';
    if (btn.textContent !== btnText) btn.textContent = btnText;
    btn.dataset.full = full ? '1' : '';
    btn.disabled = full || busy;
    btn.onclick = () => {
      onJoin(r.code, r.map);
    };
    return row;
  });
  // only touch the DOM when the order or membership changed: moving a focused node blurs it
  const inPlace = container.childElementCount === rows.length && rows.every((row, i) => container.children.item(i) === row);
  if (!inPlace) container.replaceChildren(...rows);
}

/** Fills the create-room map picker from the server's list; dev builds also offer the test arena. */
function renderMaps(maps: string[] | undefined): void {
  if (!maps?.length) return; // older server: keep the built-in options
  const offered = maps.filter((m) => m !== 'testarena' || import.meta.env.DEV);
  const select = el<HTMLSelectElement>('menu-map');
  const current = [...select.options].map((o) => o.value);
  if (current.join('\n') === offered.join('\n')) return;
  const chosen = select.value;
  select.replaceChildren(
    ...offered.map((m) => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = mapDisplayName(m);
      return opt;
    }),
  );
  if (offered.includes(chosen)) select.value = chosen;
}

let removeVisibilityListener: (() => void) | null = null;

let resume: ((error?: string) => void) | null = null;

/** True when the device has no fine pointer (no mouse or trackpad), such as a phone or tablet. */
export function isTouchOnly(): boolean {
  if (typeof window.matchMedia !== 'function') return false;
  return !window.matchMedia('(any-pointer: fine)').matches;
}

/** Back to the menu after a match: shows an optional message, refreshes the room list at once and restarts polling. */
export function resumeMenu(error = ''): void {
  resume?.(error);
}

/** Wires the DOM menu overlay; calls onStart() once a room is chosen and session is populated. */
export function initMenu(onStart: () => void): void {
  document.getElementById('menu-touch-note')?.toggleAttribute('hidden', !isTouchOnly());
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let polling = false; // the menu is showing (not in a match); polling also needs a visible tab
  let pollErrorShown = false; // the error line holds the poll's own message, which a good poll clears

  /** Any message other than the poll's own stays until the player acts or the menu resumes. */
  const showError = (msg: string) => {
    pollErrorShown = false;
    setErrorText(msg);
  };
  let knownRooms: RoomListing[] = []; // last listing, for map lookup on join-by-code
  const rowsByCode = new Map<string, RoomRow>(); // rendered rows, reused across polls (#147)
  // true from the first click on a create/join action until the error path or the return to the menu,
  // so a double click cannot create two rooms or start two games (#133)
  let busy = false;

  const setBusy = (value: boolean) => {
    busy = value;
    for (const id of ACTION_BUTTON_IDS) el<HTMLButtonElement>(id).disabled = value;
    for (const btn of el('menu-rooms').querySelectorAll('button')) btn.disabled = value || btn.dataset.full === '1';
  };

  const refreshRooms = () => {
    listRooms()
      .then(({ maps, rooms }) => {
        if (pollErrorShown) showError('');
        knownRooms = rooms;
        renderRooms(rooms, rowsByCode, join, busy);
        renderMaps(maps);
      })
      .catch(() => {
        setErrorText('cannot reach server — start it with: npm run dev:server');
        pollErrorShown = true;
      });
  };

  const stopPolling = () => {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  };

  /** Polls once now and every few seconds, but only while the menu shows in a visible tab (#147). */
  const startPolling = () => {
    stopPolling();
    if (!polling || document.hidden) return;
    refreshRooms();
    refreshTimer = setInterval(refreshRooms, ROOM_LIST_REFRESH_MS);
  };

  removeVisibilityListener?.();
  const onVisibility = () => {
    if (document.hidden) stopPolling();
    else startPolling();
  };
  document.addEventListener('visibilitychange', onVisibility);
  removeVisibilityListener = () => {
    document.removeEventListener('visibilitychange', onVisibility);
  };

  const enterRoom = (method: MatchStartMethod, code: string, map: string, botsRequested?: typeof session.botsRequested) => {
    session.name = playerName();
    session.roomCode = code;
    session.map = map;
    session.botsRequested = botsRequested;
    session.entry = method;
    polling = false;
    stopPolling();
    onStart();
  };

  resume = (error = '') => {
    setBusy(false);
    showError(error);
    polling = true;
    startPolling();
  };

  const join = (code: string, map?: string, method: MatchStartMethod = 'join_list') => {
    if (busy) return;
    unlockAudio(); // still inside the click, so the browser lets the context start
    setBusy(true);
    showError('');
    const normalized = code.toUpperCase();
    // the server's welcome message corrects any wrong guess (session:restart)
    const roomMap = map ?? knownRooms.find((r) => r.code === normalized)?.map ?? 'dust2';
    enterRoom(method, normalized, roomMap);
  };

  const selectedDifficulty = (): 'easy' | 'normal' | 'hard' => el<HTMLSelectElement>('menu-difficulty').value as 'easy' | 'normal' | 'hard';

  el<HTMLButtonElement>('menu-quickplay').onclick = async () => {
    if (busy) return;
    unlockAudio(); // before the await: browsers only count the click itself as a gesture
    setBusy(true);
    showError('');
    try {
      const difficulty = selectedDifficulty();
      const { code, map } = await createRoom('dust2', true, difficulty);
      enterRoom('quick_match', code, map, { perTeam: 5, difficulty });
    } catch (err) {
      setBusy(false);
      showError(createFailureMessage(err, 'could not create a match — is the server running?'));
    }
  };

  el<HTMLButtonElement>('menu-create').onclick = async () => {
    if (busy) return;
    unlockAudio(); // before the await: browsers only count the click itself as a gesture
    setBusy(true);
    showError('');
    try {
      const map = el<HTMLSelectElement>('menu-map').value;
      const backfillBots = el<HTMLInputElement>('menu-backfill').checked;
      const { code, map: confirmedMap } = await createRoom(map, backfillBots, selectedDifficulty());
      enterRoom('create_room', code, confirmedMap);
    } catch (err) {
      setBusy(false);
      showError(createFailureMessage(err, 'could not create a room — is the server running?'));
    }
  };

  el<HTMLButtonElement>('menu-join').onclick = () => {
    if (busy) return;
    const code = el<HTMLInputElement>('menu-join-code').value.trim();
    if (!code) {
      showError('enter a room code');
      return;
    }
    join(code, undefined, 'join_code');
  };
  el<HTMLInputElement>('menu-join-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el<HTMLButtonElement>('menu-join').click();
  });

  resume();
}
