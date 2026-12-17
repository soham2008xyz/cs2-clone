// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const { initPause, teardownPause, isPauseOpen } = await import('../src/pause.js');

function el(id: string): HTMLElement {
  return document.getElementById(id)!;
}
function press(key: string, target: EventTarget = window): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

let onLeave: Mock<() => void>;
let onOpen: Mock<() => void>;
let onClose: Mock<() => void>;

beforeEach(() => {
  document.body.innerHTML = `
    <input id="chat-input" />
    <div id="pause" hidden>
      <button id="pause-resume"></button>
      <button id="pause-leave"></button>
    </div>`;
  teardownPause();
  onLeave = vi.fn<() => void>();
  onOpen = vi.fn<() => void>();
  onClose = vi.fn<() => void>();
  initPause({ onLeave, onOpen, onClose });
});

describe('pause panel', () => {
  it('Esc opens the panel and Esc again closes it', () => {
    press('Escape');
    expect(el('pause').hidden).toBe(false);
    expect(isPauseOpen()).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
    press('Escape');
    expect(el('pause').hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Resume closes the panel', () => {
    press('Escape');
    el('pause-resume').click();
    expect(el('pause').hidden).toBe(true);
    expect(isPauseOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('Leave match closes the panel and calls onLeave once', () => {
    press('Escape');
    el('pause-leave').click();
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(el('pause').hidden).toBe(true);
  });

  it('ignores Esc typed in a text field (the chat box uses it to cancel)', () => {
    press('Escape', el('chat-input'));
    expect(el('pause').hidden).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    press('Enter');
    expect(el('pause').hidden).toBe(true);
  });

  it('does nothing after teardown, and re-init does not stack listeners', () => {
    teardownPause();
    press('Escape');
    expect(el('pause').hidden).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();

    const open2 = vi.fn<() => void>();
    initPause({ onLeave, onOpen: open2, onClose });
    initPause({ onLeave, onOpen: open2, onClose });
    press('Escape');
    expect(open2).toHaveBeenCalledTimes(1);
  });

  it('teardown hides an open panel', () => {
    press('Escape');
    teardownPause();
    expect(el('pause').hidden).toBe(true);
    expect(isPauseOpen()).toBe(false);
  });
});
