// Esc pause panel (DOM overlay, like the chat). Multiplayer never stops the
// match: the panel only blocks local input until the player resumes or leaves.

interface PauseHandlers {
  onLeave: () => void;
  onOpen: () => void;
  onClose: () => void;
}

let handlers: PauseHandlers | null = null; // null while no match owns the panel
let open = false;
let listenerAttached = false;

function panel(): HTMLDialogElement | null {
  const el = document.getElementById('pause');
  return el instanceof HTMLDialogElement ? el : null;
}

// Non-modal show(): a modal dialog would let the browser close it on Esc
// (via `cancel`) and fight the keydown toggle below.
function showPanel(next: boolean): void {
  const el = panel();
  if (!el) return;
  if (next) el.show();
  else if (el.open) el.close();
}

function setOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  showPanel(next);
  if (next) handlers?.onOpen();
  else handlers?.onClose();
}

function isTextField(target: EventTarget | null): boolean {
  const tag = target instanceof Element ? target.tagName : '';
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

/** Points the panel at the current scene. Safe to call on every match start. */
export function initPause(next: PauseHandlers): void {
  handlers = next;
  open = false;
  showPanel(false);
  const resume = document.getElementById('pause-resume');
  if (resume) {
    resume.onclick = () => {
      setOpen(false);
    };
  }
  const leave = document.getElementById('pause-leave');
  if (leave) {
    leave.onclick = () => {
      const onLeave = handlers?.onLeave;
      setOpen(false);
      onLeave?.();
    };
  }
  if (listenerAttached) return;
  listenerAttached = true;
  window.addEventListener('keydown', (e) => {
    // the chat box uses Esc to cancel; leave that to it
    if (!handlers || e.key !== 'Escape' || isTextField(e.target)) return;
    e.preventDefault();
    setOpen(!open);
  });
}

export function isPauseOpen(): boolean {
  return open;
}

/** Hides the panel and drops the scene callbacks (match over or left). */
export function teardownPause(): void {
  open = false;
  handlers = null;
  showPanel(false);
}
