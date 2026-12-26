import { idleToShutDown } from './pc-watch';
import { amountDue, inputEvents, pcStats } from './pc-agents.module';

describe('pcStats', () => {
  it('keeps numbers in range and a real MAC only', () => {
    expect(pcStats({ cpu: 140, ram: 51.26, gpuTemp: 'hot', mac: 'aa-bb-cc-dd-ee-ff' })).toMatchObject({
      cpu: 100,
      ram: 51.3,
      gpuTemp: null,
      mac: 'AA-BB-CC-DD-EE-FF',
    });
    expect(pcStats({ mac: 'x; rm -rf' })?.mac).toBeNull();
    expect(pcStats(undefined)).toBeNull();
  });
});

describe('inputEvents', () => {
  it('passes valid events and drops or clamps the rest', () => {
    expect(
      inputEvents([
        { t: 'm', x: 0.5, y: 2 },
        { t: 'd', x: 0.1, y: 0.1, b: 7 },
        { t: 'k', vk: 65, up: true },
        { t: 'k', vk: 999 },
        { t: 'w', dy: 99999 },
        { t: 'x' },
        { t: 'm', x: 'a', y: 0 },
        'junk',
        null,
      ]),
    ).toEqual([
      { t: 'm', x: 0.5, y: 1 },
      { t: 'd', x: 0.1, y: 0.1, b: 0 },
      { t: 'k', vk: 65, up: true },
      { t: 'w', dy: 2400 },
    ]);
  });
});

describe('amountDue', () => {
  it('subtracts every payment and never goes below zero', () => {
    expect(amountDue({ finalAmount: 95 })).toBe(95);
    expect(amountDue({ finalAmount: 95, cashAmount: 20, onlineAmount: null, walletAmount: 10, creditPaid: 5 })).toBe(60);
    expect(amountDue({ finalAmount: 50, cashAmount: 60 })).toBe(0);
  });
});

describe('idleToShutDown', () => {
  it('picks online PCs free for the set minutes since their last session', () => {
    const now = 100 * 60_000;
    const free = new Map([
      ['m:1', now - 31 * 60_000],
      ['m:2', now - 10 * 60_000],
      ['m:3', now - 45 * 60_000],
    ]);
    expect(idleToShutDown(free, (k) => k !== 'm:3', now, 30)).toEqual(['m:1']);
    expect(idleToShutDown(free, () => true, now, null)).toEqual([]);
  });
});
