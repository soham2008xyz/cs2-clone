// Builds the static landing page into site/dist.
//   node site/build.mjs
// Env overrides:
//   CS2D_GAME_URL  where "Play now" points (default: the live game)
//   CS2D_REPO_URL  where the GitHub links point
//   CS2D_SITE_URL  where this page is hosted; social previews need absolute URLs
//   CS2D_GA_MEASUREMENT_ID  GA4 property; unset/empty uses DEFAULT_GA_MEASUREMENT_ID, "off" disables
// The controls table is generated from the "## Controls" table in README.md so
// the two never drift apart. No dependencies: plain Node only.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_GAME_URL = 'https://cs2d.sohambanerjee.me/';
export const DEFAULT_REPO_URL = 'https://github.com/soham2008xyz/cs2-clone';
export const DEFAULT_SITE_URL = 'https://soham2008xyz.github.io/cs2-clone/';
// Same property as the game client (packages/client/src/analytics.ts).
export const DEFAULT_GA_MEASUREMENT_ID = 'G-78Z8QWX50W';

const siteDir = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(siteDir);

export function escapeHtml(s) {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Rejects anything that isn't an absolute http(s) URL, so a bad env value fails the build. */
export function checkUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be http(s): ${JSON.stringify(value)}`);
  }
  return url.href;
}

/** GA4 ID to embed, or null when disabled. Anything that isn't a G- ID fails the build. */
export function resolveMeasurementId(value) {
  const id = (value ?? '').trim();
  if (id.toLowerCase() === 'off') return null;
  if (id === '') return DEFAULT_GA_MEASUREMENT_ID;
  if (!/^G-[A-Z0-9]{4,20}$/.test(id)) {
    throw new Error(`CS2D_GA_MEASUREMENT_ID is not a GA4 measurement ID: ${JSON.stringify(id)}`);
  }
  return id;
}

/** localStorage key and values shared with the game client (packages/client/src/analytics.ts). */
export const CONSENT_KEY = 'cs2d:analytics';

/**
 * gtag.js snippet for <head>. Opt-in: it loads GA only when the visitor turned
 * on the footer switch (localStorage cs2d:analytics = 'on') and the browser
 * sends neither Do Not Track nor Global Privacy Control. Once loaded it sends a
 * play_click event for "Play now" links (data-cta) and carries the GA client ID
 * over to the game's domain. It also wires the footer switch.
 */
export function renderAnalytics(id, gameUrl) {
  if (!id) return '';
  const gameHost = new URL(gameUrl).hostname;
  return analyticsSetup(id) + analyticsStartStop(id, gameHost) + ANALYTICS_SWITCH;
}

/** Opens the snippet: consent key, Do Not Track / GPC check and storage helpers. */
function analyticsSetup(id) {
  return `    <script>
      (function () {
        var KEY = '${CONSENT_KEY}';
        var OFF = 'ga-disable-${id}';
        var n = navigator;
        var dnt = n.doNotTrack != null ? n.doNotTrack : window.doNotTrack != null ? window.doNotTrack : n.msDoNotTrack;
        var refused = dnt === '1' || dnt === 'yes' || n.globalPrivacyControl === true;
        var started = false;
        function stored() {
          try { return localStorage.getItem(KEY); } catch (e) { return null; }
        }
        function save(v) {
          try { localStorage.setItem(KEY, v); } catch (e) {}
        }
        function gtag() { window.dataLayer.push(arguments); }
`;
}

/** start() loads gtag.js and tracks Play clicks; stop() turns GA off and clears its cookies. */
function analyticsStartStop(id, gameHost) {
  return `        function start() {
          window[OFF] = false;
          if (started) return;
          started = true;
          var s = document.createElement('script');
          s.async = true;
          s.src = 'https://www.googletagmanager.com/gtag/js?id=${id}';
          document.head.appendChild(s);
          window.dataLayer = window.dataLayer || [];
          gtag('js', new Date());
          gtag('config', '${id}', {
            allow_google_signals: false,
            allow_ad_personalization_signals: false,
            linker: { domains: [${JSON.stringify(gameHost)}] }
          });
          document.addEventListener('click', function (e) {
            var a = e.target.closest && e.target.closest('a[data-cta]');
            if (a && !window[OFF]) gtag('event', 'play_click', { location: a.getAttribute('data-cta') });
          });
        }
        function stop() {
          window[OFF] = true;
          var parts = location.hostname.split('.');
          document.cookie.split(';').forEach(function (c) {
            var name = c.split('=')[0].trim();
            if (name !== '_ga' && name.indexOf('_ga_') !== 0) return;
            for (var i = 0; i <= parts.length - 1; i++) {
              var d = i === parts.length - 1 ? '' : '; domain=.' + parts.slice(i).join('.');
              document.cookie = name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + d;
            }
          });
        }
`;
}

/** Closes the snippet: starts GA if allowed and wires the footer switch, also across tabs. */
const ANALYTICS_SWITCH = `        if (!refused && stored() === 'on') start();
        document.addEventListener('DOMContentLoaded', function () {
          var box = document.getElementById('analytics-toggle');
          var status = document.getElementById('analytics-status');
          if (!box) return;
          if (refused) {
            box.checked = false;
            box.disabled = true;
            if (status) status.textContent = 'Off: your browser sends Do Not Track or Global Privacy Control.';
            return;
          }
          box.checked = stored() === 'on';
          box.addEventListener('change', function () {
            save(box.checked ? 'on' : 'off');
            if (box.checked) start(); else stop();
          });
          // Another tab changed the choice: follow it here too.
          window.addEventListener('storage', function (e) {
            if (e.key !== KEY && e.key !== null) return;
            box.checked = e.key !== null && e.newValue === 'on';
            if (box.checked) start(); else stop();
          });
        });
      })();
    </script>`;

/** Footer privacy note with the analytics switch; a one-liner when GA is off in this build. */
export function renderPrivacy(id) {
  if (!id) return '      <p class="privacy">This page does not use analytics.</p>';
  return `      <div class="privacy">
        <label for="analytics-toggle">
          <input type="checkbox" id="analytics-toggle" />
          Share usage stats (Google Analytics)
        </label>
        <span id="analytics-status" aria-live="polite"></span>
        <p>
          Off unless you turn it on. When on, this page loads Google Analytics, which sets cookies and sends
          Google page views and clicks on "Play now" so we can see how visitors find the game. Do Not Track or
          Global Privacy Control keep it off. Your choice is saved in this browser; the game has its own switch
          in its menu.
        </p>
      </div>`;
}

/** Returns [key, action] rows from the first markdown table under `## Controls`. */
export function parseControls(readme) {
  const lines = readme.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Controls\s*$/.test(l));
  if (start === -1) throw new Error('README.md has no "## Controls" section');
  const rows = [];
  let inTable = false;
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (!line.trim().startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = line
      .trim()
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replaceAll(String.raw`\|`, '|'));
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // separator row
    rows.push(cells);
  }
  if (rows.length < 2) throw new Error('README.md "## Controls" table is empty');
  return rows.slice(1).map(([key = '', action = '']) => [key, action]); // drop the header row
}

/**
 * Escapes HTML, then renders the inline markdown a table cell is likely to hold:
 * `code` spans and **bold**. Anything else stays as plain text.
 */
export function renderInline(s) {
  return s
    .split(/(`[^`]+`)/)
    .map((part) =>
      /^`[^`]+`$/.test(part)
        ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
        : escapeHtml(part).replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<strong>$1</strong>'),
    )
    .join('');
}

/** "1 / 2 / 3" → three <kbd>s; a trailing "(hold)" stays plain text. */
export function renderKey(key) {
  const trimmed = key.trim();
  const open = trimmed.endsWith(')') ? trimmed.lastIndexOf('(') : -1;
  const main = open > 0 ? trimmed.slice(0, open).trim() : trimmed;
  const note = open > 0 ? trimmed.slice(open) : '';
  const keys = main
    .split(' / ')
    .map((k) => `<kbd>${escapeHtml(k.trim())}</kbd>`)
    .join(' / ');
  return note ? `${keys} ${escapeHtml(note)}` : keys;
}

export function renderControls(rows) {
  return rows
    .map(([key, action]) => `                <tr><td>${renderKey(key)}</td><td>${renderInline(action)}</td></tr>`)
    .join('\n');
}

export function renderPage(template, { gameUrl, repoUrl, siteUrl, controls, analytics = '', privacy = '' }) {
  const out = template
    // Function replacers: a string replacement would treat $&, $' and $$ in the values as patterns.
    .replace(/^\{\{ANALYTICS\}\}\n?/m, () => (analytics ? `${analytics}\n` : ''))
    .replace(/^\{\{PRIVACY\}\}\n?/m, () => (privacy ? `${privacy}\n` : ''))
    .replaceAll('{{SITE_URL}}', () => escapeHtml(siteUrl))
    .replaceAll('{{GAME_URL}}', () => escapeHtml(gameUrl))
    .replaceAll('{{REPO_URL}}', () => escapeHtml(repoUrl))
    .replaceAll('{{CONTROLS}}', () => controls);
  const left = /\{\{[A-Z_]+\}\}/.exec(out);
  if (left) throw new Error(`unfilled placeholder ${left[0]} in index.html`);
  return out;
}

export function build({ outDir = join(siteDir, 'dist'), env = process.env } = {}) {
  const gameUrl = checkUrl('CS2D_GAME_URL', env.CS2D_GAME_URL || DEFAULT_GAME_URL);
  const repoUrl = checkUrl('CS2D_REPO_URL', env.CS2D_REPO_URL || DEFAULT_REPO_URL);
  // Base URL for relative paths like img/x.jpg, so it must end in a slash.
  const siteBase = checkUrl('CS2D_SITE_URL', env.CS2D_SITE_URL || DEFAULT_SITE_URL);
  const siteUrl = siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
  const gaId = resolveMeasurementId(env.CS2D_GA_MEASUREMENT_ID);
  const readme = readFileSync(join(rootDir, 'README.md'), 'utf8');
  const template = readFileSync(join(siteDir, 'src', 'index.html'), 'utf8');
  const html = renderPage(template, {
    gameUrl,
    repoUrl,
    siteUrl,
    controls: renderControls(parseControls(readme)),
    analytics: renderAnalytics(gaId, gameUrl),
    privacy: renderPrivacy(gaId),
  });

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(join(siteDir, 'src'), outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.html'), html);
  // Tell GitHub Pages to serve files as-is instead of running Jekyll.
  writeFileSync(join(outDir, '.nojekyll'), '');
  return { outDir, gameUrl, repoUrl, siteUrl, gaId };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { outDir, gameUrl } = build();
  console.log(`site built into ${outDir} (Play now → ${gameUrl})`);
}
