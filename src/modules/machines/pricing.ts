/**
 * Session pricing. Keep in sync with sgh-crm-frontend/lib/utils/calculations.ts,
 * which runs the same rules to show the estimate before a session is saved.
 */

export interface RateCard {
  hourlyRate: number;
  halfHourlyRate?: number | null;
  /** { "3": 130, "5": 200 } — hours as keys */
  packageRates?: Record<string, number> | null;
}

/** Hourly (and optional half-hour) price for N controllers, e.g. { "2": { hourly: 180 } } */
export type ControllerRates = Record<string, { hourly: number; halfHourly?: number | null }>;

export interface PricedMachine extends RateCard {
  type: string;
  controllerRates?: ControllerRates | null;
}

/** Price for a duration already rounded to 30-minute blocks, from one rate card. */
export function costFromRates(minutes: number, rates: RateCard): number {
  return pricingBreakdown(minutes, rates).cost;
}

/**
 * The bill for a duration and how it was reached: `packageHours` is the package
 * used (null when plain hourly was cheapest) and `hourlyCost` what the same time
 * costs without any package, so reports can show what packages save customers.
 */
export function pricingBreakdown(
  minutes: number,
  rates: RateCard
): { cost: number; hourlyCost: number; packageHours: number | null } {
  if (minutes <= 0) return { cost: 0, hourlyCost: 0, packageHours: null };
  const { hourlyRate, halfHourlyRate } = rates;

  const timeCost = (mins: number) => {
    if (mins <= 0) return 0;
    if (!halfHourlyRate) return Math.ceil(mins / 60) * hourlyRate;
    if (mins <= 30) return halfHourlyRate;
    const fullHours = Math.floor(mins / 60);
    const rest = mins % 60;
    // Exactly 30 minutes left uses the half-hour rate; anything else is a full hour
    return fullHours * hourlyRate + (rest === 30 ? halfHourlyRate : rest > 0 ? hourlyRate : 0);
  };

  // Cheapest of: plain time-based, or one package that fits plus time-based for
  // the rest. Picking the largest package overcharged when a smaller one plus
  // extra hours cost less (3h ₹180 + 1h ₹70 = ₹250 beats a 4h ₹280 package).
  // Keys are parsed leniently: the settings screen used to store "2 hours",
  // which Number() turned into NaN so those packages never applied.
  const packages = Object.entries(rates.packageRates ?? {})
    .map(([key, price]) => ({ hours: parseFloat(key), price: Number(price) }))
    .filter((p) => p.hours > 0 && Number.isFinite(p.price) && minutes >= p.hours * 60);

  const hourlyCost = timeCost(minutes);
  return packages.reduce<{ cost: number; hourlyCost: number; packageHours: number | null }>(
    (best, p) => {
      const cost = p.price + timeCost(minutes - p.hours * 60);
      return cost < best.cost ? { cost, hourlyCost, packageHours: p.hours } : best;
    },
    { cost: hourlyCost, hourlyCost, packageHours: null }
  );
}

export function controllerCount(pcNumber?: string | null): number {
  const n = parseInt(pcNumber || '1', 10);
  return n > 0 ? n : 1;
}

/** Machines billed by number of controllers (PCNumber field holds the count). */
export function isControllerPriced(machine: Pick<PricedMachine, 'type' | 'controllerRates'>): boolean {
  return machine.type === 'ps5' || Object.keys(machine.controllerRates ?? {}).length > 0;
}

/**
 * Full play cost for a session. Controller-priced machines use the café's own
 * per-controller table (e.g. 1 → ₹100, 2 → ₹180, 3 → ₹240, 4 → ₹280); a count
 * missing from the table falls back to the base rate × controllers.
 */
export function sessionCost(machine: PricedMachine, roundedMinutes: number, pcNumber?: string | null): number {
  if (!isControllerPriced(machine)) return costFromRates(roundedMinutes, machine);

  const controllers = controllerCount(pcNumber);
  const rate = machine.controllerRates?.[String(controllers)];
  if (rate && rate.hourly > 0) {
    return costFromRates(roundedMinutes, { hourlyRate: rate.hourly, halfHourlyRate: rate.halfHourly || null });
  }
  return costFromRates(roundedMinutes, machine) * controllers;
}

/** Discount window: sessions STARTING inside it get `percent` off the play cost. */
export interface HappyHour {
  /** 0 = Sunday … 6 = Saturday; empty means every day */
  days: number[];
  /** "HH:MM", local time; `to` before `from` runs past midnight */
  from: string;
  to: string;
  percent: number;
  /** Night package: play costs at most this (₹), however long; never more than the normal price */
  maxPrice?: number | null;
}

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
};

/** Best happy-hour deal for a session starting at `start`: biggest % off and lowest price cap. */
export function happyHour(rules: HappyHour[] | null | undefined, start: Date): { percent: number; cap: number | null } {
  const now = start.getHours() * 60 + start.getMinutes();
  let best = 0;
  let cap: number | null = null;
  for (const r of rules ?? []) {
    const from = minutesOf(r.from);
    const to = minutesOf(r.to);
    // A window past midnight belongs to the day it started on
    const overnight = to <= from;
    const inWindow = overnight ? now >= from || now < to : now >= from && now < to;
    if (!inWindow) continue;
    const day = overnight && now < to ? (start.getDay() + 6) % 7 : start.getDay();
    if (r.days.length && !r.days.includes(day)) continue;
    best = Math.max(best, r.percent || 0);
    if (r.maxPrice && r.maxPrice > 0) cap = cap === null ? r.maxPrice : Math.min(cap, r.maxPrice);
  }
  return { percent: Math.min(100, Math.max(0, best)), cap };
}

/** Best happy-hour percent for a session starting at `start` (0 when none applies). */
export const happyHourPercent = (rules: HappyHour[] | null | undefined, start: Date): number => happyHour(rules, start).percent;

export const withHappyHour = (cost: number, percent: number, cap: number | null = null) => {
  const discounted = percent > 0 ? Math.round((cost * (100 - percent)) / 100) : cost;
  return cap !== null && cap > 0 ? Math.min(discounted, cap) : discounted;
};
