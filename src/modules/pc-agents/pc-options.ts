import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';

/** How PCs behave, set by the owner in Settings → PC control. */
export interface PcOptions {
  /** Shown in the agent's game launcher */
  games: { name: string; path: string }[];
  /** Process names closed whenever they start while a customer is on the PC, e.g. "cmd.exe" */
  blockedApps: string[];
  /** Done automatically when a session ends */
  cleanup: { closeApps: boolean; temp: boolean; recycleBin: boolean; downloads: boolean; browsers: boolean };
  /** "HH:MM": wake every PC (Wake-on-LAN) / shut down PCs nobody is using */
  wakeAt: string | null;
  shutdownAt: string | null;
  /** Customers can log in on a locked PC with phone + PIN and play from their wallet */
  walletLogin: boolean;
  /** With login on: customers without membership hours or wallet money may play and pay at the counter after */
  payLater: boolean;
  /** Customers can order snacks and drinks from the timer bar; staff accept in the CRM */
  snackOrders: boolean;
  /** Shut down a PC left free this many minutes after its last session (null: never) */
  idleShutdownMinutes: number | null;
  /** "HH:MM": restart free PCs every night */
  restartAt: string | null;
  /** "HH:MM": wake PCs and let Steam/Epic download game updates, then shut down free ones 2 hours later */
  updatesAt: string | null;
}

export const DEFAULT_PC_OPTIONS: PcOptions = {
  games: [],
  blockedApps: [],
  cleanup: { closeApps: true, temp: true, recycleBin: true, downloads: false, browsers: false },
  wakeAt: null,
  shutdownAt: null,
  walletLogin: false,
  payLater: true,
  snackOrders: true,
  idleShutdownMinutes: null,
  restartAt: null,
  updatesAt: null,
};

export function parsePcOptions(raw: string | undefined): PcOptions {
  try {
    const o = raw ? (JSON.parse(raw) as Partial<PcOptions>) : {};
    return { ...DEFAULT_PC_OPTIONS, ...o, cleanup: { ...DEFAULT_PC_OPTIONS.cleanup, ...o.cleanup } };
  } catch {
    return DEFAULT_PC_OPTIONS;
  }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

class GameDto {
  @IsString() @MaxLength(60) name: string;
  @IsString() @MaxLength(400) path: string;
}

class CleanupDto {
  @IsBoolean() closeApps: boolean;
  @IsBoolean() temp: boolean;
  @IsBoolean() recycleBin: boolean;
  @IsBoolean() downloads: boolean;
  @IsBoolean() browsers: boolean;
}

export class PcOptionsDto implements PcOptions {
  @IsArray() @ArrayMaxSize(60) @ValidateNested({ each: true }) @Type(() => GameDto) games: GameDto[];
  @IsArray() @ArrayMaxSize(60) @IsString({ each: true }) @Matches(/^[\w .-]{1,60}$/, { each: true, message: 'App names look like game.exe' })
  blockedApps: string[];
  @ValidateNested() @Type(() => CleanupDto) cleanup: CleanupDto;
  @IsOptional() @ValidateIf((o) => o.wakeAt !== null) @Matches(HHMM, { message: 'Times must be HH:MM' }) wakeAt: string | null;
  @IsOptional() @ValidateIf((o) => o.shutdownAt !== null) @Matches(HHMM, { message: 'Times must be HH:MM' }) shutdownAt: string | null;
  @IsBoolean() walletLogin: boolean;
  @IsBoolean() payLater: boolean;
  @IsOptional() @IsBoolean() snackOrders: boolean;
  @IsOptional() @ValidateIf((o) => o.idleShutdownMinutes !== null) @IsInt() @Min(5) @Max(600) idleShutdownMinutes: number | null;
  @IsOptional() @ValidateIf((o) => o.restartAt !== null) @Matches(HHMM, { message: 'Times must be HH:MM' }) restartAt: string | null;
  @IsOptional() @ValidateIf((o) => o.updatesAt !== null) @Matches(HHMM, { message: 'Times must be HH:MM' }) updatesAt: string | null;
}
