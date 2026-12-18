let logEl: HTMLElement | null = null; // null until the first initChat looks it up
let inputEl: HTMLInputElement | null = null; // null until the first initChat looks it up
let onSend: ((text: string) => void) | null = null;
let onToggle: ((open: boolean) => void) | null = null;
let listenerAttached = false;
let active = false; // true only while a match owns the chat overlay

/** Lines kept in the log; older ones drop off the top. */
export const CHAT_MAX_LINES = 8;
/** How long a line stays readable before it fades, unless the chat box is open. */
export const CHAT_LINE_TTL_MS = 10_000;

function openChat(): void {
  if (!inputEl) return;
  logEl?.classList.add('chat-open'); // show every kept line, even faded ones, while typing
  inputEl.style.display = 'block';
  inputEl.value = '';
  inputEl.focus();
  onToggle?.(true);
}

function closeChat(): void {
  logEl?.classList.remove('chat-open');
  if (inputEl) {
    inputEl.style.display = 'none';
    inputEl.blur();
  }
  onToggle?.(false);
}

/**
 * Wires the DOM chat overlay (real HTML input — far more robust than a Phaser
 * text field). Safe to call again on every match start; the window listener
 * is only attached once, callbacks are simply re-pointed at the new scene.
 */
export function initChat(sendCb: (text: string) => void, toggleCb: (open: boolean) => void): void {
  onSend = sendCb;
  onToggle = toggleCb;
  active = true;
  logEl = document.getElementById('chat-log');
  inputEl = document.getElementById('chat-input') as HTMLInputElement | null;
  if (listenerAttached) return;
  listenerAttached = true;

  window.addEventListener('keydown', (e) => {
    if (!active) return;
    if (inputEl && document.activeElement === inputEl) {
      // the Enter that confirms an IME word (Japanese, Chinese, Korean) must not send the line
      if (e.key === 'Enter' && !e.isComposing) {
        const text = inputEl.value.trim();
        if (text) onSend?.(text);
        closeChat();
      } else if (e.key === 'Escape') {
        closeChat();
      }
      e.stopPropagation();
      return;
    }
    if (e.key === 'Enter') {
      openChat();
      e.preventDefault();
    }
  });
}

/** Leaves the match: clears the log, hides the input and drops the scene callbacks. */
export function teardownChat(): void {
  active = false;
  onSend = null;
  onToggle = null;
  logEl?.replaceChildren();
  logEl?.classList.remove('chat-open');
  if (inputEl) {
    inputEl.style.display = 'none';
    inputEl.value = '';
    inputEl.blur();
  }
}

/**
 * Adds a line to the log. `tag` (see `teamTag`, such as "[T] ") goes in front of the
 * name, so teams differ by more than colour. The line fades after CHAT_LINE_TTL_MS; CSS keeps
 * faded lines visible while the chat box is open.
 */
export function appendChatLine(from: string, text: string, color: string, tag = ''): void {
  if (!logEl) return; // no chat log on the page (or chat not set up yet)
  const line = document.createElement('div');
  line.style.color = color;
  line.textContent = `${tag}${from}: ${text}`;
  logEl.appendChild(line);
  while (logEl.children.length > CHAT_MAX_LINES) logEl.firstElementChild?.remove();
  setTimeout(() => {
    line.classList.add('faded');
  }, CHAT_LINE_TTL_MS);
}
