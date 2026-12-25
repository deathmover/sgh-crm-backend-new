import { affordableMinutes } from './wallet.module';

describe('affordableMinutes', () => {
  // ₹40 half hour, ₹70 an hour (half-hour rule like pricing.ts)
  const cost = (m: number) => Math.floor(m / 60) * 70 + (m % 60 === 30 ? 40 : 0);

  it('buys the longest 30-minute step the balance covers', () => {
    expect(affordableMinutes(cost, 39)).toBe(0);
    expect(affordableMinutes(cost, 40)).toBe(30);
    expect(affordableMinutes(cost, 109)).toBe(60);
    expect(affordableMinutes(cost, 110)).toBe(90);
  });

  it('stops at 12 hours', () => {
    expect(affordableMinutes(cost, 100_000)).toBe(720);
  });
});
