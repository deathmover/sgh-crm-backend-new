/** What a gaming PC's agent should do right now. */
export type PcStateName = 'off' | 'locked' | 'playing' | 'maintenance';

export interface RunningEntry {
  id: string;
  startTime: Date;
  predefinedDuration: number | null;
  customer: { name: string } | null;
  walletLogin?: boolean;
}

export interface PcSession {
  entryId: string;
  customerName: string | null;
  startTime: string;
  /** null for open-ended sessions: staff end them in the CRM */
  endsAt: string | null;
  /** Customer logged in on the PC with their wallet: they may end it themselves */
  walletLogin: boolean;
}

export interface PcState {
  state: PcStateName;
  session?: PcSession;
  maintenanceUntil?: string;
}

export function sessionEnd(entry: Pick<RunningEntry, 'startTime' | 'predefinedDuration'>): Date | null {
  return entry.predefinedDuration ? new Date(entry.startTime.getTime() + entry.predefinedDuration * 60_000) : null;
}

/**
 * Decided from the session entries staff already create. A session past its end
 * locks at once, without waiting for the auto-end cron to close the entry.
 */
export function pcState(
  enabled: boolean,
  entry: RunningEntry | null,
  maintenanceUntil: number | undefined,
  now: number,
): PcState {
  if (!enabled) return { state: 'off' };
  const end = entry ? sessionEnd(entry) : null;
  if (entry && (!end || end.getTime() > now)) {
    return {
      state: 'playing',
      session: {
        entryId: entry.id,
        customerName: entry.customer?.name ?? null,
        startTime: entry.startTime.toISOString(),
        endsAt: end ? end.toISOString() : null,
        walletLogin: !!entry.walletLogin,
      },
    };
  }
  if (maintenanceUntil && maintenanceUntil > now) {
    return { state: 'maintenance', maintenanceUntil: new Date(maintenanceUntil).toISOString() };
  }
  return { state: 'locked' };
}
