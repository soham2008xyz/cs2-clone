// node --test site/
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_GA_MEASUREMENT_ID,
  DEFAULT_GAME_URL,
  DEFAULT_SITE_URL,
  build,
  checkUrl,
  escapeHtml,
  parseControls,
  renderAnalytics,
  renderControls,
  renderInline,
  renderKey,
  renderPage,
  renderPrivacy,
  resolveMeasurementId,
} from './build.mjs';

const README = `# X

## Controls

| Key | Action |
| --- | --- |
| WASD | Move |
| Tab (hold) | Scoreboard |
| 1 / 2 | Primary / secondary |

Some prose.

## Testing
| not | this |
`;

test('parseControls reads only the Controls table, without header or separator', () => {
  assert.deepEqual(parseControls(README), [
    ['WASD', 'Move'],
    ['Tab (hold)', 'Scoreboard'],
    ['1 / 2', 'Primary / secondary'],
  ]);
});

test('parseControls keeps escaped pipes inside a cell', () => {
  const readme = '## Controls\n\n| Key | Action |\n| --- | --- |\n| \\| | Pipe key |\n| X | a \\| b |\n';
  assert.deepEqual(parseControls(readme), [
    ['|', 'Pipe key'],
    ['X', 'a | b'],
  ]);
});

/** Wraps text in an element, so expected markup isn't spelled out as raw tags. */
const el = (tag, ...inner) => `${'<'}${tag}>${inner.join('')}${'<'}/${tag}>`;

test('renderInline escapes HTML and renders code spans and bold', () => {
  assert.equal(renderInline('1 < 2 > 0 & c'), '1 &lt; 2 &gt; 0 &amp; c');
  assert.equal(renderInline('**Kevlar** ($650)'), `${el('strong', 'Kevlar')} ($650)`);
  assert.equal(renderInline('type `/help` now'), `type ${el('code', '/help')} now`);
  assert.equal(renderInline('`**x**`'), el('code', '**x**'), 'no bold inside code');
  assert.equal(renderInline('a * b ** c'), 'a * b ** c', 'lone stars stay');
});

test('renderPage inserts values with $ patterns as written', () => {
  const values = ["$&", '$$', "$'", '$`', '$1'];
  for (const v of values) {
    const out = renderPage('{{CONTROLS}}|{{GAME_URL}}', { gameUrl: `https://x.test/${v}`, repoUrl: 'b', siteUrl: 'c', controls: v });
    assert.equal(out, `${v}|${escapeHtml(`https://x.test/${v}`)}`, v);
  }
});

const DOLLAR_README = [
  '## Controls',
  '',
  '| Key | Action |',
  '| --- | --- |',
  "| B | Buy ($'s shown in menu) |",
  '| K | Kit && more $& stuff |',
  '| P | Pay $$5 |',
  '| \\| | Pipe key |',
  '| D | Buy **Kevlar** with `B` |',
  '',
].join('\n');

test('controls with $&, $$, $\' and \\| reach the page as written', () => {
  const controls = renderControls(parseControls(DOLLAR_README));
  const page = renderPage('{{CONTROLS}}', { gameUrl: 'a', repoUrl: 'b', siteUrl: 'c', controls });
  const expected = [
    el('td', 'Buy ($&#39;s shown in menu)'),
    el('td', 'Kit &amp;&amp; more $&amp; stuff'),
    el('td', 'Pay $$5'),
    el('td', el('kbd', '|')) + el('td', 'Pipe key'),
    el('td', 'Buy ', el('strong', 'Kevlar'), ' with ', el('code', 'B')),
  ];
  for (const cell of expected) assert.ok(page.includes(cell), `${cell} in ${page}`);
});

test('parseControls fails loudly when the section is missing', () => {
  assert.throws(() => parseControls('# nothing here'), /Controls/);
});

test('renderKey splits alternatives and keeps qualifiers as text', () => {
  assert.equal(renderKey('WASD'), '<kbd>WASD</kbd>');
  assert.equal(renderKey('1 / 2'), '<kbd>1</kbd> / <kbd>2</kbd>');
  assert.equal(renderKey('Tab (hold)'), '<kbd>Tab</kbd> (hold)');
  assert.equal(renderKey('[ / ]'), '<kbd>[</kbd> / <kbd>]</kbd>');
  assert.equal(renderKey('<x>'), '<kbd>&lt;x&gt;</kbd>');
});

test('renderPage refuses to leave a placeholder unfilled', () => {
  assert.throws(() => renderPage('{{GAME_URL}} {{NOPE}}', { gameUrl: 'a', repoUrl: 'b', siteUrl: 'c', controls: '' }), /NOPE/);
});

test('checkUrl accepts http(s) and rejects anything else', () => {
  assert.equal(checkUrl('X', 'https://example.com'), 'https://example.com/');
  assert.throws(() => checkUrl('X', 'javascript:alert(1)'), /http/);
  assert.throws(() => checkUrl('X', 'not a url'), /valid URL/);
});

test('build writes a complete page from the real README', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cs2d-site-'));
  try {
    build({ outDir, env: {} });
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    assert.ok(html.includes(`href="${DEFAULT_GAME_URL}"`), 'Play now points at the live game');
    assert.ok(html.includes('<kbd>WASD</kbd>'), 'controls table came from README');
    assert.ok(
      html.includes(`<meta property="og:image" content="${DEFAULT_SITE_URL}img/spawn.jpg" />`),
      'og:image is absolute, as link-preview crawlers require',
    );
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(html), 'no placeholders left');
    assert.match(html, /<body>\s*<a class="skip-link" href="#top">/, 'skip link is the first thing to tab to');
    assert.ok(html.includes('<main id="top">'), 'skip link target exists');
    for (const asset of ['styles.css', 'img/fog.jpg', 'img/spawn.jpg', 'img/buy.jpg', 'img/menu.jpg', '.nojekyll']) {
      assert.ok(existsSync(join(outDir, asset)), `${asset} copied`);
    }
    // every local src/href in the page resolves to a built file
    for (const [, ref] of html.matchAll(/(?:src|href)="(?!https?:|#|data:)([^"]+)"/g)) {
      assert.ok(existsSync(join(outDir, ref)), `${ref} exists`);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('build honours CS2D_GAME_URL and CS2D_SITE_URL', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cs2d-site-'));
  try {
    // no trailing slash, as actions/configure-pages reports it
    build({ outDir, env: { CS2D_GAME_URL: 'https://play.example.com/', CS2D_SITE_URL: 'https://site.example.com/sub' } });
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    assert.ok(html.includes('href="https://play.example.com/"'));
    assert.ok(html.includes('content="https://site.example.com/sub/img/spawn.jpg"'));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('resolveMeasurementId defaults, honours overrides and "off", and rejects junk', () => {
  assert.equal(resolveMeasurementId(undefined), DEFAULT_GA_MEASUREMENT_ID);
  assert.equal(resolveMeasurementId(''), DEFAULT_GA_MEASUREMENT_ID); // unset repo variable
  assert.equal(resolveMeasurementId('G-ABC1234'), 'G-ABC1234');
  assert.equal(resolveMeasurementId('off'), null);
  assert.throws(() => resolveMeasurementId("G-1'); alert(1); //"), /GA4/);
  assert.throws(() => resolveMeasurementId('UA-123-1'), /GA4/);
});

test('build embeds GA with the default ID, tracks Play now clicks and links to the game domain', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cs2d-site-'));
  try {
    const { gaId } = build({ outDir, env: {} });
    assert.equal(gaId, DEFAULT_GA_MEASUREMENT_ID);
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    assert.ok(html.includes(`gtag/js?id=${DEFAULT_GA_MEASUREMENT_ID}`));
    assert.ok(html.includes(`gtag('config', '${DEFAULT_GA_MEASUREMENT_ID}'`));
    assert.ok(html.includes(JSON.stringify(new URL(DEFAULT_GAME_URL).hostname)), 'cross-domain linker');
    assert.ok(html.includes('doNotTrack'), 'honours Do Not Track');
    assert.ok(html.includes("'cs2d:analytics'"), 'honours the same consent flag as the game');
    const footerAt = html.indexOf('class="footer"');
    assert.ok(footerAt > 0, 'page has a footer');
    assert.ok(html.indexOf('type="checkbox" id="analytics-toggle" />') > footerAt, 'unchecked switch in the footer');
    assert.ok(html.lastIndexOf('Google Analytics') > footerAt, 'footer names the tool');
    assert.equal(html.match(/data-cta="/g)?.length, 3, 'every Play link is tagged');
    assert.ok(html.indexOf('gtag/js') < html.indexOf('</head>'));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('build honours CS2D_GA_MEASUREMENT_ID, including "off"', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cs2d-site-'));
  try {
    build({ outDir, env: { CS2D_GA_MEASUREMENT_ID: 'G-TEST1234' } });
    assert.ok(readFileSync(join(outDir, 'index.html'), 'utf8').includes('gtag/js?id=G-TEST1234'));
    build({ outDir, env: { CS2D_GA_MEASUREMENT_ID: 'off' } });
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    assert.ok(!html.includes('gtag'), 'no analytics when off');
    assert.ok(!html.includes('{{ANALYTICS}}'));
    assert.ok(!html.includes('analytics-toggle'), 'no switch when there is nothing to switch');
    assert.ok(html.includes('does not use analytics'), 'footer says so');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('renderPrivacy has an unchecked switch, a status line and a plain note', () => {
  const footer = renderPrivacy('G-TEST1234');
  assert.ok(footer.includes('type="checkbox" id="analytics-toggle" />'));
  assert.ok(!footer.includes('checked'));
  assert.ok(footer.includes('for="analytics-toggle"'));
  assert.ok(footer.includes('id="analytics-status"'));
  assert.ok(footer.includes('cookies'));
  assert.ok(renderPrivacy(null).includes('does not use analytics'));
});

/**
 * Runs the inline GA snippet against fake browser globals. `stored` is the
 * localStorage value of cs2d:analytics. Returns what it loaded plus the footer
 * switch, wired up as on DOMContentLoaded.
 */
function runAnalyticsSnippet(nav, win = {}, stored = 'on') {
  const snippet = renderAnalytics('G-TEST1234', 'https://play.example.com/');
  const open = '<script>';
  const start = snippet.indexOf(open);
  const end = snippet.lastIndexOf('</script>');
  assert.ok(start !== -1 && end > start, 'snippet is wrapped in one inline <script> element');
  const code = snippet.slice(start + open.length, end);
  const appended = [];
  const listeners = new Map();
  const store = new Map(stored == null ? [] : [['cs2d:analytics', stored]]);
  const box = {
    checked: false,
    disabled: false,
    handlers: new Map(),
    addEventListener(type, fn) {
      this.handlers.set(type, fn);
    },
    toggle(on) {
      this.checked = on;
      this.handlers.get('change')?.();
    },
  };
  const status = { textContent: '' };
  const elements = new Map([
    ['analytics-toggle', box],
    ['analytics-status', status],
  ]);
  const document = {
    cookie: '',
    createElement: (tag) => ({ tag }),
    head: { appendChild: (el) => appended.push(el) },
    getElementById: (id) => elements.get(id) ?? null,
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  };
  const localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  const winListeners = new Map();
  const context = {
    navigator: nav,
    document,
    localStorage,
    location: { hostname: 'site.example.com' },
    Date,
    addEventListener: (type, fn) => winListeners.set(type, fn),
    ...win,
  };
  context.window = context;
  runInNewContext(code, context);
  const ready = () => (listeners.get('DOMContentLoaded') ?? []).forEach((fn) => fn());
  const otherTab = (newValue) => {
    if (newValue == null) store.delete('cs2d:analytics');
    else store.set('cs2d:analytics', newValue);
    winListeners.get('storage')?.({ key: 'cs2d:analytics', newValue });
  };
  return { appended, listeners, context, store, box, status, ready, otherTab, get dataLayer() { return context.dataLayer; } };
}

test('analytics snippet loads nothing until the visitor opts in', () => {
  for (const stored of [null, 'off', 'yes', '']) {
    const r = runAnalyticsSnippet({}, {}, stored);
    assert.equal(r.appended.length, 0, `${stored}: no gtag script`);
    assert.equal(r.dataLayer, undefined, `${stored}: no dataLayer`);
    assert.equal(r.listeners.get('click'), undefined, `${stored}: no click listener`);
  }
});

test('analytics snippet honours every opt-out signal the game client honours', () => {
  const optOuts = [
    ['navigator.doNotTrack = "1"', { doNotTrack: '1' }, {}],
    ['navigator.doNotTrack = "yes"', { doNotTrack: 'yes' }, {}],
    ['window.doNotTrack = "1"', {}, { doNotTrack: '1' }],
    ['navigator.msDoNotTrack = "1"', { msDoNotTrack: '1' }, {}],
    ['navigator.globalPrivacyControl = true', { globalPrivacyControl: true }, {}],
  ];
  for (const [label, nav, win] of optOuts) {
    const r = runAnalyticsSnippet(nav, win, 'on'); // even after an opt-in
    assert.equal(r.appended.length, 0, `${label}: no gtag script`);
    assert.equal(r.dataLayer, undefined, `${label}: no dataLayer`);
    assert.equal(r.listeners.get('click'), undefined, `${label}: no click listener`);
    r.ready();
    assert.equal(r.box.disabled, true, `${label}: switch locked`);
    assert.equal(r.box.checked, false, `${label}: switch off`);
    assert.match(r.status.textContent, /Do Not Track|Global Privacy Control/);
  }
  const off = runAnalyticsSnippet({}, {}, 'off');
  assert.equal(off.appended.length, 0, 'cs2d:analytics = "off": no gtag script');
});

test('analytics snippet loads GA once the visitor has opted in', () => {
  for (const nav of [{}, { doNotTrack: '0' }, { doNotTrack: null, msDoNotTrack: '0' }, { globalPrivacyControl: false }]) {
    const r = runAnalyticsSnippet(nav);
    assert.equal(r.appended.length, 1, JSON.stringify(nav));
    assert.equal(r.appended[0].src, 'https://www.googletagmanager.com/gtag/js?id=G-TEST1234');
    assert.equal(r.dataLayer.length, 2);
    assert.equal(r.dataLayer[0][0], 'js');
    assert.equal(r.dataLayer[1][0], 'config');
    assert.equal(r.listeners.get('click').length, 1);
    r.ready();
    assert.equal(r.box.checked, true, 'switch shows the saved opt-in');
  }
});

test('footer switch turns analytics on and off and saves the choice', () => {
  const r = runAnalyticsSnippet({}, {}, null);
  r.ready();
  assert.equal(r.box.checked, false);
  assert.equal(r.box.disabled, false);
  r.box.toggle(true);
  assert.equal(r.store.get('cs2d:analytics'), 'on');
  assert.equal(r.appended.length, 1, 'GA loads at once');
  r.context.document.cookie = '_ga=GA1.1.1';
  r.box.toggle(false);
  assert.equal(r.store.get('cs2d:analytics'), 'off');
  assert.equal(r.context['ga-disable-G-TEST1234'], true, 'gtag.js told to stop sending');
  r.box.toggle(true);
  assert.equal(r.context['ga-disable-G-TEST1234'], false);
  assert.equal(r.appended.length, 1, 'no second script');
});

test('footer switch follows a choice made in another tab', () => {
  const r = runAnalyticsSnippet({}, {}, 'on');
  r.ready();
  assert.equal(r.box.checked, true);
  r.otherTab('off');
  assert.equal(r.box.checked, false, 'switch shows the new choice');
  assert.equal(r.context['ga-disable-G-TEST1234'], true, 'gtag.js told to stop sending');
  r.otherTab('on');
  assert.equal(r.box.checked, true);
  assert.equal(r.context['ga-disable-G-TEST1234'], false);
  assert.equal(r.appended.length, 1, 'no second script');
});
