import { magicPacket } from './wake-on-lan';

describe('magicPacket', () => {
  it('is 6 × FF then the MAC 16 times', () => {
    const p = magicPacket('AA-BB-CC-DD-EE-FF')!;
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6).toString('hex')).toBe('ffffffffffff');
    expect(p.subarray(96).toString('hex')).toBe('aabbccddeeff');
  });

  it('rejects things that are not a MAC', () => {
    expect(magicPacket('00:00:00:00:00:00')).toBeNull();
    expect(magicPacket('nope')).toBeNull();
  });
});
