// Google Analytics 4 (gtag.js), loaded only in production builds or when an ID is set explicitly.
//
//   VITE_GA_MEASUREMENT_ID unset or ''  → DEFAULT_GA_MEASUREMENT_ID in `vite build`, off in dev/test
//   VITE_GA_MEASUREMENT_ID=G-XXXXXXX    → that property (also in dev, for the GA DebugView)
//   VITE_GA_MEASUREMENT_ID=off          → never load GA
//
// Opt-in: nothing loads until the player turns on the switch in the menu, which stores
// localStorage['cs2d:analytics'] = 'on' ('off' when turned off). Do Not Track and
// Global Privacy Control keep it off whatever is stored. Events never carry player
// names, chat or room codes.

export const DEFAULT_GA_MEASUREMENT_ID = 'G-78Z8QWX50W';
export const OPT_OUT_KEY = 'cs2d:analytics';
const ID_PATTERN = /^G-[A-Z0-9]{4,20}$/;

type GaWindow = Window & { dataLayer?: unknown[]; gtag?: typeof gtag };

export type MatchStartMethod = 'quick_match' | 'create_room' | 'join_code' | 'join_list';

let dataLayer: unknown[] | null = null; // set once GA is started
let paused = false; // GA was started this visit, then the player turned it off
let matchStartedAt: number | null = null;

/** Picks the measurement ID from the build env; null means analytics stays off. */
export function resolveMeasurementId(raw: string | undefined, prod: boolean): string | null {
  const value = (raw ?? '').trim();
  if (value.toLowerCase() === 'off') return null;
  if (value === '') return prod ? DEFAULT_GA_MEASUREMENT_ID : null;
  if (!ID_PATTERN.test(value)) {
    console.warn(`analytics disabled: VITE_GA_MEASUREMENT_ID is not a GA4 ID: ${JSON.stringify(value)}`);
    return null;
  }
  return value;
}

/** True when the browser sends Do Not Track or Global Privacy Control. */
export function browserRefusesTracking(win: Window = window): boolean {
  const nav = win.navigator as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string };
  const dnt = nav.doNotTrack ?? (win as Window & { doNotTrack?: string }).doNotTrack ?? nav.msDoNotTrack;
  return dnt === '1' || dnt === 'yes' || nav.globalPrivacyControl === true;
}

/** True only when the player opted in and the browser sends no DNT/GPC signal. */
export function trackingAllowed(win: Window = window): boolean {
  if (browserRefusesTracking(win)) return false;
  try {
    return win.localStorage.getItem(OPT_OUT_KEY) === 'on';
  } catch {
    return false; // storage blocked: no way to have opted in
  }
}

/** Injects gtag.js and sends the initial page_view. Returns whether GA was started. */
export function initAnalytics(id: string | null, win: Window = window): boolean {
  if (dataLayer !== null || !id || !trackingAllowed(win)) return false;
  const w = win as GaWindow;
  const doc = win.document;
  w.dataLayer ??= [];
  dataLayer = w.dataLayer;
  w.gtag = gtag;
  gtag('js', new Date());
  gtag('config', id, { allow_google_signals: false, allow_ad_personalization_signals: false });

  const script = doc.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  doc.head.appendChild(script);
  return true;
}

/** Saves the player's choice and starts, pauses or resumes GA to match. */
export function setAnalyticsConsent(on: boolean, id: string | null, win: Window = window): void {
  try {
    win.localStorage.setItem(OPT_OUT_KEY, on ? 'on' : 'off');
  } catch {
    // storage blocked: the choice lasts for this visit only
  }
  applyConsent(on, id, win);
}

/** Starts, pauses or resumes GA for a choice already saved (here or in another tab). */
function applyConsent(on: boolean, id: string | null, win: Window): void {
  const w = win as Window & Record<string, unknown>;
  if (on) {
    if (id) w[`ga-disable-${id}`] = false;
    paused = false;
    initAnalytics(id, win);
    return;
  }
  if (id) w[`ga-disable-${id}`] = true; // gtag.js stops sending hits for this property
  paused = true;
  clearGaCookies(win);
}

/** Deletes _ga / _ga_* cookies on this host and each parent domain gtag may have used. */
function clearGaCookies(win: Window): void {
  const doc = win.document;
  const names = doc.cookie
    .split(';')
    .map((c) => c.split('=')[0].trim())
    .filter((n) => n === '_ga' || n.startsWith('_ga_'));
  const parts = win.location.hostname.split('.');
  const domains = [''];
  for (let i = 0; i < parts.length - 1; i++) domains.push(`; domain=.${parts.slice(i).join('.')}`);
  for (const name of names) {
    for (const d of domains) doc.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${d}`;
  }
}

/**
 * Wires the menu's analytics switch (#menu-analytics) and its status line
 * (#menu-analytics-status). Locked off when the build has no GA ID or the
 * browser sends DNT/GPC.
 */
export function initPrivacyControl(id: string | null, win: Window = window): void {
  const doc = win.document;
  const box = doc.getElementById('menu-analytics');
  if (!(box instanceof HTMLInputElement)) return;
  const status = doc.getElementById('menu-analytics-status');
  const say = (text: string) => {
    if (status) status.textContent = text;
  };
  if (!id || browserRefusesTracking(win)) {
    box.checked = false;
    box.disabled = true;
    say(id ? 'Off: your browser sends Do Not Track or Global Privacy Control.' : 'Analytics is off in this build.');
    return;
  }
  box.disabled = false;
  box.checked = trackingAllowed(win);
  say('');
  box.addEventListener('change', () => {
    setAnalyticsConsent(box.checked, id, win);
  });
  // Another tab changed the choice: follow it here too.
  win.addEventListener('storage', (e: StorageEvent) => {
    if (e.key !== OPT_OUT_KEY && e.key !== null) return; // null: storage was cleared
    const on = e.newValue === 'on' && e.key !== null;
    box.checked = on;
    applyConsent(on, id, win);
  });
}

/** The standard gtag() shim. gtag.js reads the real `arguments` object from dataLayer, not an array. */
function gtag(...args: unknown[]): void {
  // eslint-disable-next-line prefer-rest-params -- gtag.js needs the arguments object itself (see above)
  if (args.length > 0 && !paused) dataLayer?.push(arguments);
}

/** Sends a GA event; a no-op while analytics is off. */
export function track(event: string, params: Record<string, string | number | boolean> = {}): void {
  gtag('event', event, params);
}

export function trackMatchStart(method: MatchStartMethod, map: string, mode: 'bots' | 'online', now = Date.now()): void {
  matchStartedAt = now;
  track('match_start', { method, map, mode });
}

/** The match reached match_end; result is from the local player's side. */
export function trackMatchEnd(result: 'win' | 'loss', map: string, now = Date.now()): void {
  track('match_end', { result, map, duration_sec: elapsedSec(now) });
  matchStartedAt = null;
}

/** Back at the menu without a match_end (quit, kicked, connection lost). */
export function trackMatchLeave(reason: 'error' | 'quit', now = Date.now()): void {
  if (matchStartedAt === null) return;
  track('match_leave', { reason, duration_sec: elapsedSec(now) });
  matchStartedAt = null;
}

function elapsedSec(now: number): number {
  return matchStartedAt === null ? 0 : Math.max(0, Math.round((now - matchStartedAt) / 1000));
}

/** Test hook: forget the dataLayer and match timer. */
export function resetAnalytics(): void {
  dataLayer = null;
  paused = false;
  matchStartedAt = null;
}
