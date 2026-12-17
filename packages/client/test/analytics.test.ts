// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GA_MEASUREMENT_ID,
  OPT_OUT_KEY,
  initAnalytics,
  initPrivacyControl,
  resetAnalytics,
  setAnalyticsConsent,
  resolveMeasurementId,
  track,
  trackMatchEnd,
  trackMatchLeave,
  trackMatchStart,
  trackingAllowed,
} from '../src/analytics.js';

type GaWindow = Window & { dataLayer?: IArguments[]; gtag?: unknown; doNotTrack?: string };

function fakeWindow(nav: Record<string, unknown> = {}, stored: string | null = 'on'): GaWindow {
  const store = new Map<string, string>();
  if (stored !== null) store.set(OPT_OUT_KEY, stored);
  return {
    navigator: nav,
    document,
    location: { hostname: 'play.example.com' },
    listeners: new Map<string, (e: unknown) => void>(),
    addEventListener(type: string, fn: (e: unknown) => void) {
      (this as unknown as { listeners: Map<string, (e: unknown) => void> }).listeners.set(type, fn);
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
  } as unknown as GaWindow;
}

const events = (w: GaWindow) =>
  (w.dataLayer ?? []).map((a) => Array.from(a)).filter((a) => a[0] === 'event').map((a) => [a[1], a[2]]);

beforeEach(() => {
  resetAnalytics();
  document.head.innerHTML = '';
});
afterEach(() => vi.restoreAllMocks());

describe('resolveMeasurementId', () => {
  it('uses the default only in production builds when unset or empty', () => {
    expect(resolveMeasurementId(undefined, true)).toBe(DEFAULT_GA_MEASUREMENT_ID);
    expect(resolveMeasurementId('', true)).toBe(DEFAULT_GA_MEASUREMENT_ID);
    expect(resolveMeasurementId(undefined, false)).toBeNull();
    expect(resolveMeasurementId(' ', false)).toBeNull();
  });

  it('honours an explicit ID in any mode, and "off" everywhere', () => {
    expect(resolveMeasurementId('G-ABC1234', false)).toBe('G-ABC1234');
    expect(resolveMeasurementId('off', true)).toBeNull();
    expect(resolveMeasurementId('OFF', false)).toBeNull();
  });

  it('rejects values that are not GA4 IDs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(resolveMeasurementId('UA-1234-1', true)).toBeNull();
    expect(resolveMeasurementId('G-"><script>', true)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('trackingAllowed', () => {
  it('is off until the player opts in', () => {
    expect(trackingAllowed(fakeWindow({}, null))).toBe(false);
    expect(trackingAllowed(fakeWindow({}, 'yes'))).toBe(false);
    expect(trackingAllowed(fakeWindow({}, 'off'))).toBe(false);
    expect(trackingAllowed(fakeWindow({}, 'on'))).toBe(true);
  });

  it('Do Not Track and Global Privacy Control win over an opt-in', () => {
    expect(trackingAllowed(fakeWindow({ doNotTrack: '1' }))).toBe(false);
    expect(trackingAllowed(fakeWindow({ globalPrivacyControl: true }))).toBe(false);
  });

  it('stays off when storage throws', () => {
    const w = fakeWindow();
    (w as unknown as { localStorage: unknown }).localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(trackingAllowed(w)).toBe(false);
  });
});

describe('consent', () => {
  it('loads nothing for a first-time visitor', () => {
    const w = fakeWindow({}, null);
    expect(initAnalytics('G-ABC1234', w)).toBe(false);
    expect(w.dataLayer).toBeUndefined();
    expect(document.head.querySelector('script')).toBeNull();
  });

  it('opting in saves the choice and loads GA at once', () => {
    const w = fakeWindow({}, null);
    setAnalyticsConsent(true, 'G-ABC1234', w);
    expect(w.localStorage.getItem(OPT_OUT_KEY)).toBe('on');
    expect(document.head.querySelectorAll('script')).toHaveLength(1);
  });

  it('opting out saves the choice, stops reports and clears GA cookies', () => {
    const w = fakeWindow({}, null);
    setAnalyticsConsent(true, 'G-ABC1234', w);
    document.cookie = '_ga=GA1.1.123; path=/';
    document.cookie = '_ga_ABC1234=GS1.1.456; path=/';
    setAnalyticsConsent(false, 'G-ABC1234', w);
    expect(w.localStorage.getItem(OPT_OUT_KEY)).toBe('off');
    expect((w as unknown as Record<string, unknown>)['ga-disable-G-ABC1234']).toBe(true);
    expect(document.cookie).not.toMatch(/_ga/);
    track('after_opt_out');
    expect(events(w)).toEqual([]);
  });

  it('opting back in within the same visit resumes reports without a second script', () => {
    const w = fakeWindow({}, null);
    setAnalyticsConsent(true, 'G-ABC1234', w);
    setAnalyticsConsent(false, 'G-ABC1234', w);
    setAnalyticsConsent(true, 'G-ABC1234', w);
    expect((w as unknown as Record<string, unknown>)['ga-disable-G-ABC1234']).toBe(false);
    expect(document.head.querySelectorAll('script')).toHaveLength(1);
    track('back');
    expect(events(w)).toEqual([['back', {}]]);
  });
});

describe('initPrivacyControl', () => {
  const html =
    '<input type="checkbox" id="menu-analytics" /><span id="menu-analytics-status"></span>';
  const box = () => document.getElementById('menu-analytics') as HTMLInputElement;
  const status = () => document.getElementById('menu-analytics-status')!.textContent;

  beforeEach(() => {
    document.body.innerHTML = html;
  });

  it('starts unchecked and turns GA on and off from the switch', () => {
    const w = fakeWindow({}, null);
    initPrivacyControl('G-ABC1234', w);
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(false);
    box().click();
    expect(w.localStorage.getItem(OPT_OUT_KEY)).toBe('on');
    expect(document.head.querySelectorAll('script')).toHaveLength(1);
    box().click();
    expect(w.localStorage.getItem(OPT_OUT_KEY)).toBe('off');
  });

  it('follows a choice made in another tab', () => {
    const w = fakeWindow({}, 'on');
    initPrivacyControl('G-ABC1234', w);
    initAnalytics('G-ABC1234', w);
    const fire = (newValue: string | null) =>
      (w as unknown as { listeners: Map<string, (e: unknown) => void> }).listeners.get('storage')!({
        key: OPT_OUT_KEY,
        newValue,
      });
    fire('off');
    expect(box().checked).toBe(false);
    expect((w as unknown as Record<string, unknown>)['ga-disable-G-ABC1234']).toBe(true);
    track('after_other_tab_opt_out');
    expect(events(w)).toEqual([]);
    fire('on');
    expect(box().checked).toBe(true);
    track('back');
    expect(events(w)).toEqual([['back', {}]]);
  });

  it('shows a saved opt-in as checked', () => {
    initPrivacyControl('G-ABC1234', fakeWindow({}, 'on'));
    expect(box().checked).toBe(true);
  });

  it('is locked off when the browser sends Do Not Track or GPC', () => {
    initPrivacyControl('G-ABC1234', fakeWindow({ globalPrivacyControl: true }, 'on'));
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(true);
    expect(status()).toMatch(/Do Not Track|Global Privacy Control/);
  });

  it('is locked off when the build has no analytics', () => {
    initPrivacyControl(null, fakeWindow({}, 'on'));
    expect(box().checked).toBe(false);
    expect(box().disabled).toBe(true);
    expect(status()).toMatch(/off in this build/);
  });

  it('does nothing when the menu has no switch', () => {
    document.body.innerHTML = '';
    expect(() => initPrivacyControl('G-ABC1234', fakeWindow())).not.toThrow();
  });
});

describe('initAnalytics', () => {
  it('is a no-op without an ID or when tracking is refused', () => {
    expect(initAnalytics(null, fakeWindow())).toBe(false);
    const dnt = fakeWindow({ doNotTrack: '1' });
    expect(initAnalytics('G-ABC1234', dnt)).toBe(false);
    expect(dnt.dataLayer).toBeUndefined();
    expect(document.head.querySelector('script')).toBeNull();
    track('anything'); // must not throw while off
  });

  it('loads gtag.js once and configures the property', () => {
    const w = fakeWindow();
    expect(initAnalytics('G-ABC1234', w)).toBe(true);
    expect(initAnalytics('G-ABC1234', w)).toBe(false);
    const scripts = document.head.querySelectorAll('script');
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.src).toBe('https://www.googletagmanager.com/gtag/js?id=G-ABC1234');
    const calls = w.dataLayer!.map((a) => Array.from(a));
    expect(calls[0]![0]).toBe('js');
    expect(calls[1]!.slice(0, 2)).toEqual(['config', 'G-ABC1234']);
  });
});

describe('match events', () => {
  it('reports start, end with result and duration, and no leave after an end', () => {
    const w = fakeWindow();
    initAnalytics('G-ABC1234', w);
    trackMatchStart('quick_match', 'dust2', 'bots', 1_000);
    trackMatchEnd('win', 'dust2', 91_400);
    trackMatchLeave('quit', 95_000);
    expect(events(w)).toEqual([
      ['match_start', { method: 'quick_match', map: 'dust2', mode: 'bots' }],
      ['match_end', { result: 'win', map: 'dust2', duration_sec: 90 }],
    ]);
  });

  it('reports a leave when the player returns to the menu mid-match', () => {
    const w = fakeWindow();
    initAnalytics('G-ABC1234', w);
    trackMatchLeave('quit', 0); // no match yet: ignored
    trackMatchStart('join_code', 'mirage', 'online', 0);
    trackMatchLeave('error', 30_000);
    expect(events(w)).toEqual([
      ['match_start', { method: 'join_code', map: 'mirage', mode: 'online' }],
      ['match_leave', { reason: 'error', duration_sec: 30 }],
    ]);
  });
});

describe('menu markup', () => {
  it('has the analytics switch, its status line and a privacy note', async () => {
    const { default: html } = await import('../index.html?raw');
    document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
    const box = document.getElementById('menu-analytics') as HTMLInputElement | null;
    expect(box?.type).toBe('checkbox');
    expect(box?.hasAttribute('checked')).toBe(false);
    expect(document.querySelector('label[for="menu-analytics"]')).not.toBeNull();
    expect(document.getElementById('menu-analytics-status')).not.toBeNull();
    expect(document.getElementById('menu-privacy')?.textContent).toMatch(/Google Analytics/);
  });
});
