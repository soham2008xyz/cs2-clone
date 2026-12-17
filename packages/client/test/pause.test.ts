// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// jsdom has HTMLDialogElement and its `open` attribute but not show()/close().
const proto = HTMLDialogElement.prototype as Partial<HTMLDialogElement>;
proto.show ??= function (this: HTMLDialogElement) {
  this.open = true;
};
proto.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const { initPause, teardownPause, isPauseOpen } = await import('../src/pause.js');

function el(id: string): HTMLElement {
  return document.getElementById(id)!;
}
function isShown(): boolean {
  return (el('pause') as HTMLDialogElement).open;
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
    <dialog id="pause">
      <button id="pause-resume"></button>
      <button id="pause-leave"></button>
    </dialog>`;
  teardownPause();
  onLeave = vi.fn<() => void>();
  onOpen = vi.fn<() => void>();
  onClose = vi.fn<() => void>();
  initPause({ onLeave, onOpen, onClose });
});

describe('pause panel', () => {
  it('is a native dialog shown non-modally', () => {
    const show = vi.spyOn(HTMLDialogElement.prototype, 'show');
    press('Escape');
    expect(show).toHaveBeenCalledTimes(1);
    show.mockRestore();
  });

  it('Esc opens the panel and Esc again closes it', () => {
    press('Escape');
    expect(isShown()).toBe(true);
    expect(isPauseOpen()).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
    press('Escape');
    expect(isShown()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Resume closes the panel', () => {
    press('Escape');
    el('pause-resume').click();
    expect(isShown()).toBe(false);
    expect(isPauseOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('Leave match closes the panel and calls onLeave once', () => {
    press('Escape');
    el('pause-leave').click();
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(isShown()).toBe(false);
  });

  it('ignores Esc typed in a text field (the chat box uses it to cancel)', () => {
    press('Escape', el('chat-input'));
    expect(isShown()).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    press('Enter');
    expect(isShown()).toBe(false);
  });

  it('does nothing after teardown, and re-init does not stack listeners', () => {
    teardownPause();
    press('Escape');
    expect(isShown()).toBe(false);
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
    expect(isShown()).toBe(false);
    expect(isPauseOpen()).toBe(false);
  });
});
