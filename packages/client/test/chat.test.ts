// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_LINE_TTL_MS, appendChatLine, initChat, teardownChat } from '../src/chat.js';

function setUpDom(): void {
  document.body.innerHTML = '<div id="chat-log"></div><input id="chat-input" style="display:none" />';
}

describe('appendChatLine', () => {
  beforeEach(() => {
    setUpDom();
    initChat(
      () => {},
      () => {},
    );
  });

  it('renders text via textContent, not innerHTML — no XSS from chat text', () => {
    appendChatLine('Attacker', '<img src=x onerror=alert(1)>', '#fff');
    const log = document.getElementById('chat-log')!;
    expect(log.children).toHaveLength(1);
    expect(log.children[0].textContent).toBe('Attacker: <img src=x onerror=alert(1)>');
    expect(log.innerHTML).not.toContain('<img');
  });

  it('caps the log at 8 lines, dropping the oldest first', () => {
    for (let i = 0; i < 12; i++) appendChatLine('P', `msg ${i}`, '#fff');
    const log = document.getElementById('chat-log')!;
    expect(log.children).toHaveLength(8);
    // oldest 4 (msg 0..3) evicted; the surviving window is msg 4..11
    expect(log.children[0].textContent).toBe('P: msg 4');
    expect(log.children[7].textContent).toBe('P: msg 11');
  });
});

describe('chat line team tag and fade', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setUpDom();
    initChat(
      () => {},
      () => {},
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('puts the team letter in front of the name, so colour is not the only cue', () => {
    appendChatLine('Ann', 'rush B', '#ffd280', '[T] ');
    appendChatLine('Bob', 'ok', '#9cc4ff', '[CT] ');
    appendChatLine('Server', 'warmup', '#aaa');
    const lines = [...document.getElementById('chat-log')!.children].map((c) => c.textContent);
    expect(lines).toEqual(['[T] Ann: rush B', '[CT] Bob: ok', 'Server: warmup']);
  });

  it('fades a line after the TTL, and marks the log open while typing', () => {
    appendChatLine('P', 'hi', '#fff');
    const log = document.getElementById('chat-log')!;
    const line = log.children[0];
    vi.advanceTimersByTime(CHAT_LINE_TTL_MS - 1);
    expect(line.classList.contains('faded')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(line.classList.contains('faded')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(log.classList.contains('chat-open')).toBe(true); // CSS shows faded lines again
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(log.classList.contains('chat-open')).toBe(false);
  });
});

describe('teardownChat', () => {
  beforeEach(() => {
    setUpDom();
  });

  it('clears the log, hides the input and ignores Enter until the next match', () => {
    const sent: string[] = [];
    initChat(
      (t) => sent.push(t),
      () => {},
    );
    appendChatLine('P', 'hello', '#fff');
    teardownChat();

    const log = document.getElementById('chat-log')!;
    const input = document.getElementById('chat-input') as HTMLInputElement;
    expect(log.children).toHaveLength(0);
    expect(input.style.display).toBe('none');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(input.style.display).toBe('none');
    expect(sent).toEqual([]);

    // a new match re-arms chat
    initChat(
      () => {},
      () => {},
    );
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(input.style.display).toBe('block');
    teardownChat();
  });
});
