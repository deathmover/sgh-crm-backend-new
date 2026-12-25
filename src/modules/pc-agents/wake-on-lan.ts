import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

/** "AA-BB-CC-DD-EE-FF" / "aa:bb:…" → 6 bytes, or null when it isn't a MAC */
export function macBytes(mac: string): Buffer | null {
  const hex = mac.replace(/[^0-9a-f]/gi, '');
  return hex.length === 12 && hex !== '000000000000' ? Buffer.from(hex, 'hex') : null;
}

/** 6 × 0xFF then the MAC 16 times */
export function magicPacket(mac: string): Buffer | null {
  const bytes = macBytes(mac);
  return bytes ? Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(bytes)]) : null;
}

/** Broadcast address of every IPv4 network this PC is on, plus the global one. */
function broadcasts(): string[] {
  const out = new Set(['255.255.255.255']);
  for (const i of Object.values(networkInterfaces()).flat()) {
    if (!i || i.family !== 'IPv4' || i.internal) continue;
    const ip = i.address.split('.').map(Number);
    const mask = i.netmask.split('.').map(Number);
    out.add(ip.map((b, n) => (b & mask[n]) | (~mask[n] & 255)).join('.'));
  }
  return [...out];
}

/** Sends the magic packet; the PC must have Wake-on-LAN on in BIOS and its network adapter. */
export async function wake(macs: string[]): Promise<number> {
  const packets = macs.map(magicPacket).filter((p): p is Buffer => !!p);
  if (!packets.length) return 0;
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(() => resolve()));
  socket.setBroadcast(true);
  const sends: Promise<void>[] = [];
  for (const p of packets) {
    for (const addr of broadcasts()) {
      sends.push(new Promise((resolve) => socket.send(p, 9, addr, () => resolve())));
    }
  }
  await Promise.all(sends);
  socket.close();
  return packets.length;
}
