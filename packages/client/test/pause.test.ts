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
let onToggle: Mock<(open: boolean) => void>;

beforeEach(() => {
  document.body.innerHTML = `
    <input id="chat-input" />
    <div id="pause" hidden>
      <button id="pause-resume"></button>
      <button id="pause-leave"></button>
    </div>`;
  teardownPause();
  onLeave = vi.fn<() => void>();
  onToggle = vi.fn<(open: boolean) => void>();
  initPause({ onLeave, onToggle });
});

describe('pause panel', () => {
  it('Esc opens the panel and Esc again closes it', () => {
    press('Escape');
    expect(el('pause').hidden).toBe(false);
    expect(isPauseOpen()).toBe(true);
    expect(onToggle).toHaveBeenLastCalledWith(true);
    press('Escape');
    expect(el('pause').hidden).toBe(true);
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it('Resume closes the panel', () => {
    press('Escape');
    el('pause-resume').click();
    expect(el('pause').hidden).toBe(true);
    expect(isPauseOpen()).toBe(false);
    expect(onToggle).toHaveBeenLastCalledWith(false);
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
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    press('Enter');
    expect(el('pause').hidden).toBe(true);
  });

  it('does nothing after teardown, and re-init does not stack listeners', () => {
    teardownPause();
    press('Escape');
    expect(el('pause').hidden).toBe(true);
    expect(onToggle).not.toHaveBeenCalled();

    const toggle2 = vi.fn<(open: boolean) => void>();
    initPause({ onLeave, onToggle: toggle2 });
    initPause({ onLeave, onToggle: toggle2 });
    press('Escape');
    expect(toggle2).toHaveBeenCalledTimes(1);
  });

  it('teardown hides an open panel', () => {
    press('Escape');
    teardownPause();
    expect(el('pause').hidden).toBe(true);
    expect(isPauseOpen()).toBe(false);
  });
});
