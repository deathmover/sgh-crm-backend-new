import { pcState } from './pc-state';

const now = Date.parse('2026-12-22T10:00:00Z');
const entry = (startIso: string, minutes: number | null) => ({
  id: 'e1',
  startTime: new Date(startIso),
  predefinedDuration: minutes,
  customer: { name: 'Aarav' },
});

describe('pcState', () => {
  it('is off when PC control is turned off, whatever else is true', () => {
    expect(pcState(false, entry('2026-12-22T09:30:00Z', 60), now + 60_000, now)).toEqual({ state: 'off' });
  });

  it('locks a PC with no session', () => {
    expect(pcState(true, null, undefined, now)).toEqual({ state: 'locked' });
  });

  it('plays until the session end, with the end time', () => {
    const s = pcState(true, entry('2026-12-22T09:30:00Z', 60), undefined, now);
    expect(s.state).toBe('playing');
    expect(s.session).toMatchObject({ entryId: 'e1', customerName: 'Aarav', endsAt: '2026-12-22T10:30:00.000Z' });
  });

  it('locks once the session time is over, even before the entry is ended', () => {
    expect(pcState(true, entry('2026-12-22T08:00:00Z', 120), undefined, now).state).toBe('locked');
  });

  it('keeps open-ended sessions playing with no end time', () => {
    const s = pcState(true, entry('2026-12-22T06:00:00Z', null), undefined, now);
    expect(s.state).toBe('playing');
    expect(s.session?.endsAt).toBeNull();
  });

  it('unlocks for maintenance until it expires; a session wins over it', () => {
    expect(pcState(true, null, now + 60_000, now).state).toBe('maintenance');
    expect(pcState(true, null, now - 1, now).state).toBe('locked');
    expect(pcState(true, entry('2026-12-22T09:30:00Z', 60), now + 60_000, now).state).toBe('playing');
  });
});
