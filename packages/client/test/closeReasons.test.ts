import { describe, expect, it } from 'vitest';
import { closeMessage } from '../src/net/closeReasons.js';

describe('closeMessage', () => {
  it('maps 4004 to "room not found"', () => {
    expect(closeMessage(4004, 'room not found')).toBe('room not found');
  });

  it('maps 4001 to a resumed-elsewhere message', () => {
    expect(closeMessage(4001, 'resumed elsewhere')).toBe('this player was resumed in another tab');
  });

  it('maps 4003 to "room full"', () => {
    expect(closeMessage(4003, 'room full')).toBe('room full');
  });

  it('maps 4010 to a reload hint for an outdated client', () => {
    expect(closeMessage(4010, 'protocol mismatch')).toBe('this room needs a newer client, reload the page');
  });

  it('maps 4009 to an idle kick message', () => {
    expect(closeMessage(4009, 'afk')).toBe('kicked for being idle');
  });

  it('maps 1001 (server shutdown) to a restart message', () => {
    expect(closeMessage(1001, 'server restarting')).toBe('server is restarting, rejoin in a minute');
  });

  it('treats an abnormal close (1006) as a plain disconnect', () => {
    expect(closeMessage(1006, '')).toBe('disconnected from server');
  });

  it('shows the server reason for unmapped codes', () => {
    expect(closeMessage(4999, 'maintenance')).toBe('disconnected: maintenance');
  });

  it('falls back to a generic message when there is no reason', () => {
    expect(closeMessage(1000)).toBe('disconnected from server');
  });
});
