/** What the agent reports about a PC's parts and plugged-in devices, and the warnings built from it. */

export interface Hardware {
  cpu: string | null;
  ramGb: number | null;
  gpus: string[];
  disks: string[];
}

export interface Peripherals {
  keyboard: number;
  mouse: number;
  /** USB audio devices (headsets) by name */
  headsets: string[];
}

const text = (v: unknown, max = 80) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const texts = (v: unknown) =>
  (Array.isArray(v) ? v : [])
    .map((s) => text(s))
    .filter((s): s is string => !!s)
    .slice(0, 12)
    .sort();
const count = (v: unknown) =>
  Number.isInteger(v) && (v as number) >= 0 ? Math.min(v as number, 50) : null;

/** Agents are trusted with the key, but these go to staff screens: keep short strings and numbers only. */
export function cleanHardware(raw: unknown): Hardware | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const ramGb =
    typeof r.ramGb === 'number' && Number.isFinite(r.ramGb) && r.ramGb > 0
      ? Math.round(r.ramGb * 10) / 10
      : null;
  // Remote-desktop and virtual adapters come and go; they aren't parts
  const gpus = texts(r.gpus).filter(
    (g) => !/remote display|virtual|parsec|indirect/i.test(g),
  );
  return { cpu: text(r.cpu), ramGb, gpus, disks: texts(r.disks) };
}

export function cleanPeripherals(raw: unknown): Peripherals | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const keyboard = count(r.keyboard);
  const mouse = count(r.mouse);
  if (keyboard === null || mouse === null) return null;
  return { keyboard, mouse, headsets: texts(r.headsets) };
}

/** Items in `a` that are not in `b`, counting repeats (two identical disks, one removed). */
function missing(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i === -1) return true;
    left.splice(i, 1);
    return false;
  });
}

/** Human lines for every part that changed, or [] if it's the same PC. */
export function hardwareChanges(before: Hardware, after: Hardware): string[] {
  const out: string[] = [];
  // Usable memory moves a little between boots; a removed stick is at least 2 GB
  if (
    before.ramGb !== null &&
    after.ramGb !== null &&
    Math.abs(before.ramGb - after.ramGb) >= 1.5
  )
    out.push(
      `RAM ${Math.round(before.ramGb)} GB → ${Math.round(after.ramGb)} GB`,
    );
  if (before.cpu && after.cpu && before.cpu !== after.cpu)
    out.push(`CPU changed: ${before.cpu} → ${after.cpu}`);
  for (const g of missing(before.gpus, after.gpus))
    out.push(`Graphics card removed: ${g}`);
  for (const g of missing(after.gpus, before.gpus))
    out.push(`Graphics card added: ${g}`);
  for (const d of missing(before.disks, after.disks))
    out.push(`Disk removed: ${d}`);
  for (const d of missing(after.disks, before.disks))
    out.push(`Disk added: ${d}`);
  return out;
}

/** What was unplugged since the last report; plugging things in is not news. */
export function unplugged(before: Peripherals, after: Peripherals): string[] {
  const out: string[] = [];
  if (after.keyboard < before.keyboard)
    out.push(
      after.keyboard === 0
        ? 'Keyboard unplugged'
        : 'A keyboard device was unplugged',
    );
  if (after.mouse < before.mouse)
    out.push(
      after.mouse === 0 ? 'Mouse unplugged' : 'A mouse device was unplugged',
    );
  for (const h of missing(before.headsets, after.headsets))
    out.push(`Headset unplugged: ${h}`);
  return out;
}

export const HOT_GPU = 85;
export const HOT_CPU = 90;
export const LOW_DISK_GB = 20;

/** Live warnings for the PCs page: hot parts and a nearly full system drive. */
export function healthWarnings(
  s: {
    gpuTemp: number | null;
    cpuTemp: number | null;
    disk: number | null;
    diskFreeGb: number | null;
  } | null,
): string[] {
  if (!s) return [];
  const out: string[] = [];
  if (s.gpuTemp !== null && s.gpuTemp >= HOT_GPU)
    out.push(`GPU hot (${Math.round(s.gpuTemp)}°C)`);
  if (s.cpuTemp !== null && s.cpuTemp >= HOT_CPU)
    out.push(`CPU hot (${Math.round(s.cpuTemp)}°C)`);
  if (
    s.diskFreeGb !== null &&
    (s.diskFreeGb < LOW_DISK_GB || (s.disk !== null && s.disk < 10))
  )
    out.push(`Disk almost full (${Math.round(s.diskFreeGb)} GB free)`);
  return out;
}

/** PCs that have sat free `minutes` since their last session ended and are still online. */
export function idleToShutDown(
  freeSince: Map<string, number>,
  online: (key: string) => boolean,
  now: number,
  minutes: number | null,
): string[] {
  if (!minutes) return [];
  return [...freeSince]
    .filter(([key, since]) => now - since >= minutes * 60_000 && online(key))
    .map(([key]) => key);
}
