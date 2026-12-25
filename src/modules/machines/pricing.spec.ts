import { happyHourPercent, withHappyHour } from './pricing';

// 2026-12-21 is a Monday (day 1)
const at = (hhmm: string, date = '2026-12-21') => new Date(`${date}T${hhmm}:00`);

describe('happyHourPercent', () => {
  const rules = [
    { days: [1, 2, 3, 4, 5], from: '10:00', to: '14:00', percent: 20 },
    { days: [], from: '23:00', to: '02:00', percent: 30 },
  ];

  it('applies inside a weekday window, not at its end', () => {
    expect(happyHourPercent(rules, at('10:00'))).toBe(20);
    expect(happyHourPercent(rules, at('13:59'))).toBe(20);
    expect(happyHourPercent(rules, at('14:00'))).toBe(0);
  });

  it('skips days not listed', () => {
    expect(happyHourPercent(rules, at('11:00', '2026-12-20'))).toBe(0); // Sunday
  });

  it('runs past midnight and counts it as the starting day', () => {
    expect(happyHourPercent(rules, at('23:30'))).toBe(30);
    expect(happyHourPercent(rules, at('01:00', '2026-12-22'))).toBe(30);
    const satNight = [{ days: [6], from: '23:00', to: '02:00', percent: 50 }];
    expect(happyHourPercent(satNight, at('01:00', '2026-12-20'))).toBe(50); // Sun 1am = Sat night
    expect(happyHourPercent(satNight, at('01:00', '2026-12-21'))).toBe(0);
  });

  it('takes the best rule and rounds the cost', () => {
    expect(happyHourPercent([...rules, { days: [], from: '12:00', to: '13:00', percent: 25 }], at('12:30'))).toBe(25);
    expect(withHappyHour(70, 25)).toBe(53);
    expect(withHappyHour(70, 0)).toBe(70);
  });
});
