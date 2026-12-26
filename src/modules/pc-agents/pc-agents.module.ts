import { randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import * as bcrypt from 'bcrypt';
import type { Request, Response } from 'express';
import { PrismaService } from '../../config/database.config';
import { Public } from '../../common/decorators/public.decorator';
import { OwnerOnly } from '../../common/decorators/owner-only.decorator';
import { EntriesModule } from '../entries/entries.module';
import { EntriesService } from '../entries/entries.service';
import { MachinesModule } from '../machines/machines.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { MembershipsService } from '../memberships/memberships.service';
import { MachinesService } from '../machines/machines.service';
import { isControllerPriced, type PricedMachine } from '../machines/pricing';
import { SettingsModule, SettingsService } from '../settings/settings.module';
import {
  WalletModule,
  WalletService,
  affordableMinutes,
} from '../wallet/wallet.module';
import { parsePcOptions, PcOptionsDto, type PcOptions } from './pc-options';
import { pcState, type RunningEntry } from './pc-state';
import { wake } from './wake-on-lan';
import { cleanHardware, cleanPeripherals, hardwareChanges, healthWarnings, idleToShutDown, unplugged, type Hardware, type Peripherals } from './pc-watch';
import type { EntryItemInputDto } from '../products/dto/product.dto';

const KEY_SETTING = 'pc_agent_key';
const OPTIONS_SETTING = 'pc_options';
const MACS_SETTING = 'pc_macs';
const DEVICES_SETTING = 'pc_devices';
const PARTS_SETTING = 'pc_parts'; // each PC's last known hardware and plugged-in devices
const ALERTS_SETTING = 'pc_alerts'; // open theft / hardware alerts, so a CRM restart keeps them
const MAX_ALERTS = 50;
const AFTER_SESSION_MS = 60 * 60_000; // an unplug this soon after a session is pinned on that customer
const ORDER_TTL_MS = 30 * 60_000;
const UPDATE_SEND_MS = 60 * 60_000; // PCs that come online this long after the update time still get told
const UPDATE_RUN_MS = 2 * 60 * 60_000; // then free PCs are shut down again
const MAX_PENDING_DEVICES = 100; // unassigned agents kept; the oldest go first
const ONLINE_MS = 15_000; // agents poll every 3 s
const COMMAND_TTL_MS = 2 * 60_000; // a PC that was off shouldn't shut down when it comes back
const WATCH_MS = 10_000; // the screen viewer asks for a frame at least this often
const LOGIN_TRIES = 5;
// PC-login sessions ended this long ago or less still pop up at the counter for payment
const COLLECT_WINDOW_MS = 12 * 60 * 60_000;

/** What's still owed on a bill after every kind of payment. */
export function amountDue(e: {
  finalAmount: number;
  cashAmount?: number | null;
  onlineAmount?: number | null;
  creditAmount?: number | null;
  creditPaid?: number | null;
  walletAmount?: number | null;
}): number {
  const paid = (e.cashAmount ?? 0) + (e.onlineAmount ?? 0) + (e.creditAmount ?? 0) + (e.creditPaid ?? 0) + (e.walletAmount ?? 0);
  return Math.max(0, Math.round(e.finalAmount - paid));
}

// Same 12 h cap as a wallet login
const MAX_LOGIN_MINUTES = 720;
const LOGIN_LOCK_MS = 5 * 60_000;
const REQUEST_MINUTES = [30, 60, 120];
const REQUEST_TTL_MS = 15 * 60_000; // an unanswered request from the lock screen expires
const STAFF_UNLOCK_MINUTES = 30;

export const COMMAND_TYPES = [
  'shutdown',
  'restart',
  'message',
  'maintenance',
  'killapps',
  'cleanup',
  'wake',
  'updates',
] as const;
type CommandType = (typeof COMMAND_TYPES)[number];
type QueuedType = Exclude<CommandType, 'maintenance' | 'wake'>;

const DEVICE_ID = /^[A-Za-z0-9-]{16,64}$/;

/** A newly installed agent introducing itself (no key yet) */
export class AgentRegisterDto {
  @Matches(DEVICE_ID) deviceId: string;
  @IsString() @MaxLength(64) hostname: string;
}

export class AgentPollDto {
  @IsString() @MaxLength(40) machineId: string;
  @IsString() @MaxLength(20) pcNumber: string;
  @IsOptional() @Matches(DEVICE_ID) deviceId?: string;
  @IsOptional() @IsString() @MaxLength(64) hostname?: string;
  @IsOptional() @IsString() @MaxLength(20) version?: string;
  /** Health numbers; cleaned by pcStats() */
  @IsOptional() @IsObject() stats?: Record<string, unknown>;
  /** Parts and plugged-in devices; cleaned in pc-watch.ts */
  @IsOptional() @IsObject() hardware?: Record<string, unknown>;
  @IsOptional() @IsObject() peripherals?: Record<string, unknown>;
}

export class AgentUnitDto {
  @IsString() @MaxLength(40) machineId: string;
  @IsString() @MaxLength(20) pcNumber: string;
}

class OrderLineDto {
  @IsString() @MaxLength(40) productId: string;
  @IsInt() @Min(1) @Max(20) quantity: number;
}

export class OrderDto extends AgentUnitDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => OrderLineDto) items: OrderLineDto[];
}

export class AlertIdDto {
  @IsString() @MaxLength(20) id: string;
}

export class SwapPcDto {
  @IsString() @MaxLength(40) machineId: string;
  @IsString() @MaxLength(20) from: string;
  @IsString() @MaxLength(20) to: string;
}

export class AgentLoginDto extends AgentUnitDto {
  @IsString() @MaxLength(20) phone: string;
  @Matches(/^\d{4,6}$/, { message: 'PIN is 4 to 6 digits' }) pin: string;
}

export class TimeRequestDto extends AgentUnitDto {
  @IsIn(REQUEST_MINUTES) minutes: number;
  @IsOptional() @IsString() @MaxLength(40) name?: string;
}

export class StaffLoginDto extends AgentUnitDto {
  @IsString() @MaxLength(60) username: string;
  @IsString() @MaxLength(100) password: string;
}

export class AssignDeviceDto extends AgentUnitDto {
  @Matches(DEVICE_ID) deviceId: string;
}

export class DeviceDto {
  @Matches(DEVICE_ID) deviceId: string;
}

export class DownloadsDto extends AgentUnitDto {
  @IsBoolean() allow: boolean;
}

export class ChatDto extends AgentUnitDto {
  @IsString() @MaxLength(300) text: string;
}

export class PcCommandDto extends AgentUnitDto {
  @IsIn(COMMAND_TYPES) type: CommandType;
  @IsOptional() @IsString() @MaxLength(300) text?: string;
  /** maintenance only: minutes the PC stays unlocked; 0 ends maintenance */
  @IsOptional() @IsInt() @Min(0) @Max(480) minutes?: number;
}

export class PcInputDto extends AgentUnitDto {
  /** Checked one by one in inputEvents() */
  @IsArray() @ArrayMaxSize(100) events: unknown[];
}

export class FrameQueryDto extends AgentUnitDto {
  @IsOptional() @IsBoolean() control?: boolean;
}

export interface PcStats {
  cpu: number | null; // % busy
  ram: number | null; // % used
  disk: number | null; // % free on the system drive
  diskFreeGb: number | null;
  gpuTemp: number | null; // °C (NVIDIA only)
  gpuLoad: number | null; // %
  cpuTemp: number | null; // °C, only where Windows exposes a thermal sensor
  uptimeHours: number | null;
  mac: string | null;
}

const num = (v: unknown, max: number) =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(0, Math.round(v * 10) / 10))
    : null;

/** Agents are trusted with the key, but stats still go to staff screens: keep only numbers and a MAC. */
export function pcStats(
  raw: Record<string, unknown> | undefined,
): PcStats | null {
  if (!raw) return null;
  const mac =
    typeof raw.mac === 'string' &&
    /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(raw.mac)
      ? raw.mac.toUpperCase()
      : null;
  return {
    cpu: num(raw.cpu, 100),
    ram: num(raw.ram, 100),
    disk: num(raw.disk, 100),
    diskFreeGb: num(raw.diskFreeGb, 100_000),
    gpuTemp: num(raw.gpuTemp, 150),
    gpuLoad: num(raw.gpuLoad, 100),
    cpuTemp: num(raw.cpuTemp, 150),
    uptimeHours: num(raw.uptimeHours, 100_000),
    mac,
  };
}

/** Remote-control events: m = move, d/u = button down/up (0 left, 1 middle, 2 right), w = wheel, k = key (Windows VK code). x/y are 0–1 of the screen. */
export type InputEvent =
  | { t: 'm' | 'd' | 'u'; x: number; y: number; b?: number }
  | { t: 'w'; dy: number }
  | { t: 'k'; vk: number; up: boolean };

export function inputEvents(raw: unknown[]): InputEvent[] {
  const unit = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(1, Math.max(0, v))
      : null;
  const out: InputEvent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (e.t === 'm' || e.t === 'd' || e.t === 'u') {
      const x = unit(e.x);
      const y = unit(e.y);
      if (x === null || y === null) continue;
      out.push(
        e.t === 'm'
          ? { t: 'm', x, y }
          : { t: e.t, x, y, b: e.b === 1 || e.b === 2 ? e.b : 0 },
      );
    } else if (
      e.t === 'w' &&
      typeof e.dy === 'number' &&
      Number.isFinite(e.dy)
    ) {
      out.push({
        t: 'w',
        dy: Math.max(-2400, Math.min(2400, Math.round(e.dy))),
      });
    } else if (
      e.t === 'k' &&
      Number.isInteger(e.vk) &&
      (e.vk as number) > 0 &&
      (e.vk as number) < 256
    ) {
      out.push({ t: 'k', vk: e.vk as number, up: e.up === true });
    }
  }
  return out;
}

interface QueuedCommand {
  id: string;
  type: QueuedType;
  text?: string;
  at: number;
}

interface ChatMessage {
  id: string;
  from: 'pc' | 'staff';
  text: string;
  at: string;
}

export interface PcAlert {
  id: string;
  key: string;
  kind: 'peripheral' | 'hardware';
  lines: string[];
  /** "during Rahul's session" / "after Rahul's session (ended 14:30)" / null */
  context: string | null;
  at: string;
  /** hardware only: what the PC has now, kept as normal once staff accept it */
  hardware?: Hardware;
}

interface SnackOrder {
  entryId: string;
  customerName: string | null;
  items: { productId: string; name: string; price: number; quantity: number }[];
  at: number;
}

const unitKey = (machineId: string, pcNumber: string) =>
  `${machineId}:${pcNumber.trim()}`;
const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

@Injectable()
export class PcAgentsService {
  // shortcut: heartbeats, commands, maintenance, chat, frames and input live in memory and are lost when the CRM restarts; move to tables if staff need history
  private seen = new Map<
    string,
    {
      at: number;
      version: string | null;
      ip: string | null;
      stats: PcStats | null;
    }
  >();
  private queue = new Map<string, QueuedCommand[]>();
  private maintenance = new Map<string, number>();
  private chats = new Map<string, ChatMessage[]>();
  private unread = new Map<string, number>();
  private frames = new Map<string, { jpeg: Buffer; at: number }>();
  private watchers = new Map<string, { until: number; control: boolean }>();
  private inputs = new Map<string, InputEvent[]>();
  private loginFails = new Map<string, { count: number; until: number }>();
  private requests = new Map<string, { minutes: number; name: string | null; at: number }>();
  // PC → the session (entry id) staff let download; ends with that session
  private downloads = new Map<string, string>();
  // Agents by device id, with the PC staff gave them; kept in system_settings
  private devices: Record<string, { hostname: string; machineId?: string; pcNumber?: string; firstSeen: string }> | null = null;
  private deviceSeen = new Map<string, { at: number; ip: string | null }>();
  // Wake-on-LAN needs the MAC while the PC is off, so these are kept in system_settings
  private macs: Record<string, string> | null = null;
  private parts: Record<string, { hardware?: Hardware; peripherals?: Peripherals }> | null = null;
  private alerts: PcAlert[] | null = null;
  private orders = new Map<string, SnackOrder>();
  // Idle shutdown: when each PC's last session ended (only while it stays free)
  private freeSince = new Map<string, number>();
  private lastState = new Map<string, string>();
  // shortcut: tonight's game-update run lives in memory; a CRM restart during the run skips its shutdown
  private updateRun: { startedAt: number; sent: Set<string> } | null = null;

  constructor(
    private prisma: PrismaService,
    private machines: MachinesService,
    private settings: SettingsService,
    private entries: EntriesService,
    private wallet: WalletService,
    private memberships: MembershipsService,
  ) {}

  // ─── Keys and options ───────────────────────────────────────────────────

  private setting(key: string) {
    return this.prisma.systemSetting.findUnique({ where: { key } });
  }

  private saveSetting(key: string, value: string) {
    return this.prisma.systemSetting.upsert({
      where: { key },
      create: { key, value, category: 'pc_agents' },
      update: { value },
    });
  }

  async agentKey(): Promise<string> {
    return (await this.setting(KEY_SETTING))?.value || this.rotateKey();
  }

  async rotateKey(): Promise<string> {
    const value = randomBytes(18).toString('base64url');
    await this.saveSetting(KEY_SETTING, value);
    return value;
  }

  async isValidKey(given: string | undefined): Promise<boolean> {
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(await this.agentKey());
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async options(): Promise<PcOptions> {
    return parsePcOptions((await this.setting(OPTIONS_SETTING))?.value);
  }

  async saveOptions(dto: PcOptionsDto): Promise<PcOptions> {
    const clean: PcOptions = {
      games: dto.games
        .map((g) => ({ name: g.name.trim(), path: g.path.trim() }))
        .filter((g) => g.name && g.path),
      blockedApps: [
        ...new Set(
          dto.blockedApps.map((a) => a.trim().toLowerCase()).filter(Boolean),
        ),
      ],
      cleanup: dto.cleanup,
      wakeAt: dto.wakeAt || null,
      shutdownAt: dto.shutdownAt || null,
      idleShutdownMinutes: dto.idleShutdownMinutes ?? null,
      restartAt: dto.restartAt || null,
      updatesAt: dto.updatesAt || null,
      walletLogin: dto.walletLogin,
      payLater: dto.payLater,
      snackOrders: dto.snackOrders ?? true,
    };
    await this.saveSetting(OPTIONS_SETTING, JSON.stringify(clean));
    return clean;
  }

  private async loadMacs(): Promise<Record<string, string>> {
    if (!this.macs) {
      try {
        this.macs = JSON.parse(
          (await this.setting(MACS_SETTING))?.value || '{}',
        ) as Record<string, string>;
      } catch {
        this.macs = {};
      }
    }
    return this.macs;
  }

  private async rememberMac(key: string, mac: string | null) {
    const macs = await this.loadMacs();
    if (!mac || macs[key] === mac) return;
    macs[key] = mac;
    await this.saveSetting(MACS_SETTING, JSON.stringify(macs));
  }

  // ─── Machines and sessions ──────────────────────────────────────────────

  /** PC machines only: consoles can't run the agent. */
  private async pcMachines() {
    const all = await this.machines.findAll();
    return all.filter(
      (m) => !isControllerPriced(m as unknown as PricedMachine),
    );
  }

  async setup() {
    const [{ cafeName, pcControl }, machines] = await Promise.all([
      this.settings.get(),
      this.pcMachines(),
    ]);
    const withPcs = await Promise.all(
      machines.map(async (m) => ({
        id: m.id,
        name: m.name,
        pcNumbers: (await this.machines.getPcs(m.id)).numbers,
      })),
    );
    return { cafeName, enabled: pcControl, machines: withPcs };
  }

  private runningEntries(machineIds: string[]) {
    return this.prisma.entry.findMany({
      where: {
        machineId: { in: machineIds },
        endTime: null,
        isDeleted: false,
        pcNumber: { not: null },
      },
      select: {
        id: true,
        machineId: true,
        pcNumber: true,
        startTime: true,
        predefinedDuration: true,
        walletLogin: true,
        membershipId: true,
        customer: { select: { name: true } },
      },
      orderBy: { startTime: 'desc' },
    });
  }

  private async runningOn(machineId: string, pcNumber: string) {
    const running = await this.runningEntries([machineId]);
    return (
      running.find((e) => (e.pcNumber ?? '').trim() === pcNumber.trim()) ?? null
    );
  }

  private async machineOrThrow(machineId: string) {
    const machine = await this.prisma.machine.findUnique({
      where: { id: machineId },
      select: { id: true, name: true, type: true },
    });
    if (!machine)
      throw new NotFoundException(
        'This PC is set to a machine that no longer exists. Set it up again.',
      );
    return machine;
  }

  // ─── Agent side ─────────────────────────────────────────────────────────

  async poll(dto: AgentPollDto, ip: string | null) {
    const machine = await this.machineOrThrow(dto.machineId);
    const key = unitKey(dto.machineId, dto.pcNumber);
    const now = Date.now();
    const stats = pcStats(dto.stats);
    this.seen.set(key, { at: now, version: dto.version ?? null, ip, stats });
    await this.rememberMac(key, stats?.mac ?? null);
    const assignment = dto.deviceId ? await this.trackDevice(dto, ip) : undefined;

    const [{ cafeName, pcControl }, entry, options] = await Promise.all([
      this.settings.get(),
      this.runningOn(dto.machineId, dto.pcNumber),
      this.options(),
    ]);

    const commands = (this.queue.get(key) ?? []).filter(
      (c) => now - c.at < COMMAND_TTL_MS,
    );
    this.queue.delete(key);
    if (entry) this.requests.delete(key);
    const request = pcControl ? this.openRequest(key, now) : null;
    await this.watchParts(key, dto, entry, (this.maintenance.get(key) ?? 0) > now);
    const order = this.openOrder(key, entry?.id ?? null, now);

    const st = pcState(pcControl, entry as RunningEntry | null, this.maintenance.get(key), now);
    if (st.state !== 'locked') this.freeSince.delete(key);
    else if (this.lastState.get(key) === 'playing') this.freeSince.set(key, now);
    this.lastState.set(key, st.state);

    return {
      ...st,
      cafeName,
      machineName: machine.name,
      // Agents count down against this, so a PC with a wrong clock still locks on time
      serverTime: new Date(now).toISOString(),
      commands: pcControl
        ? commands.map(({ id, type, text }) => ({ id, type, text }))
        : [],
      options: {
        games: options.games,
        blockedApps: options.blockedApps,
        cleanup: options.cleanup,
        walletLogin: pcControl && options.walletLogin,
        snackOrders: pcControl && options.snackOrders,
      },
      watch: pcControl && this.isWatched(key, now),
      chat: (this.chats.get(key) ?? []).slice(-20),
      request: request && {
        minutes: request.minutes,
        at: new Date(request.at).toISOString(),
      },
      downloadsAllowed: pcControl && this.downloadsAllowed(key, entry),
      order: order && {
        at: new Date(order.at).toISOString(),
        total: order.items.reduce((n, i) => n + i.price * i.quantity, 0),
        items: order.items.map((i) => ({ name: i.name, quantity: i.quantity })),
      },
      // The PC staff gave this device in the CRM; the agent switches to it (null: none any more)
      ...(assignment !== undefined && { assignment }),
    };
  }

  private isWatched(key: string, now = Date.now()) {
    return (this.watchers.get(key)?.until ?? 0) > now;
  }

  /** A screen frame from the agent; the answer carries pending remote-control input. */
  frame(machineId: string, pcNumber: string, jpeg: Buffer) {
    const key = unitKey(machineId, pcNumber);
    if (Buffer.isBuffer(jpeg) && jpeg.length)
      this.frames.set(key, { jpeg, at: Date.now() });
    const watcher = this.watchers.get(key);
    const watch = this.isWatched(key);
    const events =
      watch && watcher?.control ? (this.inputs.get(key) ?? []) : [];
    this.inputs.delete(key);
    if (!watch) this.frames.delete(key);
    return { watch, events };
  }

  /** Customer logs in on a locked PC; play time is what their wallet can pay for. */
  async login(dto: AgentLoginDto) {
    const [{ pcControl }, options] = await Promise.all([
      this.settings.get(),
      this.options(),
    ]);
    if (!pcControl || !options.walletLogin)
      throw new ForbiddenException(
        'Wallet login is turned off. Ask at the counter.',
      );

    const fk = unitKey(dto.machineId, dto.pcNumber);
    const fails = this.loginFails.get(fk);
    if (fails && fails.until > Date.now())
      throw new ForbiddenException(
        'Too many wrong tries. Wait 5 minutes or ask at the counter.',
      );

    const digits = dto.phone.replace(/\D/g, '');
    const last10 = digits.slice(-10);
    const customer =
      last10.length === 10
        ? await this.prisma.customer.findFirst({
            where: {
              phone: { in: [digits, last10, `91${last10}`, `+91${last10}`] },
            },
            select: {
              id: true,
              name: true,
              walletBalance: true,
              pinHash: true,
            },
          })
        : null;
    if (
      !customer?.pinHash ||
      !(await bcrypt.compare(dto.pin, customer.pinHash))
    ) {
      this.failedTry(fk);
      throw new UnauthorizedException('Wrong phone number or PIN');
    }
    this.loginFails.delete(fk);

    const machine = await this.machineOrThrow(dto.machineId);
    if (await this.runningOn(dto.machineId, dto.pcNumber))
      throw new BadRequestException(
        'This PC already has a session. Ask at the counter.',
      );
    const elsewhere = await this.prisma.entry.findFirst({
      where: {
        customerId: customer.id,
        walletLogin: true,
        endTime: null,
        isDeleted: false,
      },
      select: { pcNumber: true },
    });
    if (elsewhere)
      throw new BadRequestException(
        `You're already logged in on PC ${elsewhere.pcNumber}. Log out there first.`,
      );

    const start = new Date();
    // Members play on their prepaid hours first; unused hours go back at logout
    const membership = (await this.memberships.isMembershipEnabled())
      ? await this.memberships.getActiveMembership(customer.id, machine.type)
      : null;
    const memberMinutes = membership
      ? Math.min(MAX_LOGIN_MINUTES, Math.floor(membership.hoursRemaining * 60))
      : 0;
    if (membership && memberMinutes >= 1) {
      const hours = memberMinutes / 60;
      await this.memberships.deductHours(membership.id, hours);
      try {
        await this.prisma.entry.create({
          data: {
            customerId: customer.id,
            machineId: dto.machineId,
            pcNumber: dto.pcNumber.trim(),
            startTime: start,
            predefinedDuration: memberMinutes,
            finalAmount: 0,
            paymentStatus: 'paid',
            membershipId: membership.id,
            membershipHours: hours,
            walletLogin: true,
            billedBy: 'PC login',
            notes: 'Logged in on the PC; membership hours',
          },
        });
      } catch (e) {
        await this.memberships.refundHours(membership.id, hours);
        throw e;
      }
      return {
        ok: true,
        customerName: customer.name,
        minutes: memberMinutes,
        balance: customer.walletBalance,
        membershipHours: membership.hoursRemaining,
      };
    }

    const cost = await this.wallet.costFn(dto.machineId, dto.pcNumber, start);
    const minutes = affordableMinutes(cost, customer.walletBalance);
    if (!minutes && options.payLater) {
      // Open session, billed for the time played; the counter collects when it ends
      await this.prisma.entry.create({
        data: {
          customerId: customer.id,
          machineId: dto.machineId,
          pcNumber: dto.pcNumber.trim(),
          startTime: start,
          finalAmount: 0,
          walletLogin: true,
          billedBy: 'PC login',
          notes: 'Logged in on the PC; pays at the counter',
        },
      });
      return { ok: true, customerName: customer.name, minutes: null, balance: customer.walletBalance };
    }
    if (!minutes) {
      throw new BadRequestException(
        `Your wallet has ₹${customer.walletBalance}; 30 minutes here costs ₹${cost(30)}. Top up at the counter.`,
      );
    }

    await this.prisma.entry.create({
      data: {
        customerId: customer.id,
        machineId: dto.machineId,
        pcNumber: dto.pcNumber.trim(),
        startTime: start,
        predefinedDuration: minutes,
        // 0 = billed from the time actually played when it ends
        finalAmount: 0,
        walletLogin: true,
        billedBy: 'PC login',
        notes: 'Logged in on the PC; paid from wallet',
      },
    });
    return {
      ok: true,
      customerName: customer.name,
      minutes,
      balance: customer.walletBalance,
    };
  }

  /** Ends a wallet-login session from the PC; the wallet pays for the time played. */
  async logout(dto: AgentUnitDto) {
    const entry = await this.runningOn(dto.machineId, dto.pcNumber);
    if (!entry?.walletLogin)
      throw new BadRequestException(
        'Only sessions started with a wallet login can be ended on the PC',
      );
    const ended = await this.entries.endEntry(
      entry.id,
      { endTime: new Date().toISOString(), paymentType: entry.membershipId ? 'membership' : 'cash' },
      false,
      'PC login',
    );
    return { ok: true, due: amountDue(ended) };
  }

  /** Sessions the customer ended on the PC (or that timed out) with money still owed, newest first. */
  async toCollect() {
    const { pcControl } = await this.settings.get();
    if (!pcControl) return [];
    const ended = await this.prisma.entry.findMany({
      where: {
        walletLogin: true,
        billedBy: 'PC login',
        isDeleted: false,
        endTime: { gte: new Date(Date.now() - COLLECT_WINDOW_MS) },
        paymentStatus: { not: 'paid' },
      },
      include: { customer: true, machine: true },
      orderBy: { endTime: 'desc' },
      take: 20,
    });
    return ended.filter((e) => amountDue(e) > 0);
  }

  chatFromPc(dto: ChatDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    this.addChat(key, 'pc', dto.text);
    this.unread.set(key, (this.unread.get(key) ?? 0) + 1);
    return { ok: true };
  }

  private addChat(key: string, from: ChatMessage['from'], text: string) {
    const clean = text.trim();
    if (!clean) throw new BadRequestException('Type a message');
    const list = this.chats.get(key) ?? [];
    list.push({
      id: randomBytes(6).toString('hex'),
      from,
      text: clean,
      at: new Date().toISOString(),
    });
    this.chats.set(key, list.slice(-50));
  }

  // ─── CRM side ───────────────────────────────────────────────────────────

  /** Every PC with its agent, health, chat and session, for the CRM's PCs page. */
  async list() {
    const [{ pcControl }, machines, macs, devices] = await Promise.all([
      this.settings.get(),
      this.pcMachines(),
      this.loadMacs(),
      this.loadDevices(),
    ]);
    const running = await this.runningEntries(machines.map((m) => m.id));
    const now = Date.now();

    const groups = await Promise.all(
      machines.map(async (m) => {
        // A PC given to an agent shows even if it isn't in the category's list yet
        const assigned = Object.values(devices).filter((d) => d.machineId === m.id && d.pcNumber).map((d) => d.pcNumber!);
        const numbers = [...new Set([...(await this.machines.getPcs(m.id)).numbers, ...assigned])].sort((a, b) =>
          a.localeCompare(b, undefined, { numeric: true }),
        );
        return {
          machineId: m.id,
          machineName: m.name,
          machineType: m.type,
          pcs: numbers.map((pcNumber) => {
            const key = unitKey(m.id, pcNumber);
            const hb = this.seen.get(key);
            const entry =
              running.find(
                (e) =>
                  e.machineId === m.id &&
                  (e.pcNumber ?? '').trim() === pcNumber,
              ) ?? null;
            return {
              pcNumber,
              online: !!hb && now - hb.at < ONLINE_MS,
              lastSeen: hb ? new Date(hb.at).toISOString() : null,
              agentVersion: hb?.version ?? null,
              ip: hb?.ip ?? null,
              stats: hb?.stats ?? null,
              warnings: hb && now - hb.at < ONLINE_MS ? healthWarnings(hb.stats) : [],
              canWake: !!macs[key],
              hostname: Object.values(devices).find((d) => d.machineId === m.id && d.pcNumber === pcNumber)?.hostname ?? null,
              downloadsAllowed: this.downloadsAllowed(key, entry),
              chat: (this.chats.get(key) ?? []).slice(-20),
              unread: this.unread.get(key) ?? 0,
              ...pcState(
                pcControl,
                entry as RunningEntry | null,
                this.maintenance.get(key),
                now,
              ),
            };
          }),
        };
      }),
    );
    return { enabled: pcControl, machines: groups };
  }

  /**
   * Moves the session on one PC to another PC of the same category, swapping with the
   * session there if it has one. Only the PC number changes: start, time, bill and
   * payments stay with the customer. The agents pick it up on their next poll.
   */
  async swap(dto: SwapPcDto) {
    const from = dto.from.trim();
    const to = dto.to.trim();
    if (from === to) throw new BadRequestException('Pick a different PC');
    const { numbers } = await this.machines.getPcs(dto.machineId);
    if (!numbers.includes(from) || !numbers.includes(to))
      throw new BadRequestException('Both PCs must be in the same category');
    const [a, b] = await Promise.all([
      this.runningOn(dto.machineId, from),
      this.runningOn(dto.machineId, to),
    ]);
    if (!a) throw new BadRequestException(`PC ${from} has no session to move`);
    await this.prisma.$transaction([
      this.prisma.entry.update({ where: { id: a.id }, data: { pcNumber: to } }),
      ...(b
        ? [this.prisma.entry.update({ where: { id: b.id }, data: { pcNumber: from } })]
        : []),
    ]);
    return { ok: true, swapped: !!b };
  }

  async command(dto: PcCommandDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    if (dto.type === 'maintenance') {
      const minutes = dto.minutes ?? 30;
      if (minutes > 0) this.maintenance.set(key, Date.now() + minutes * 60_000);
      else this.maintenance.delete(key);
      return { ok: true };
    }
    if (dto.type === 'wake') {
      const mac = (await this.loadMacs())[key];
      if (!mac)
        throw new BadRequestException(
          `PC ${dto.pcNumber} hasn't reported its network card yet. Turn it on once with the agent running.`,
        );
      await wake([mac]);
      return { ok: true };
    }
    this.enqueue(key, dto.type, dto.text);
    return { ok: true };
  }

  private failedTry(fk: string) {
    const count = (this.loginFails.get(fk)?.count ?? 0) + 1;
    this.loginFails.set(
      fk,
      count >= LOGIN_TRIES
        ? { count: 0, until: Date.now() + LOGIN_LOCK_MS }
        : { count, until: 0 },
    );
  }

  /** Staff unlock a PC from its lock screen with their CRM login. */
  async staffLogin(dto: StaffLoginDto) {
    const fk = `staff:${unitKey(dto.machineId, dto.pcNumber)}`;
    if ((this.loginFails.get(fk)?.until ?? 0) > Date.now())
      throw new ForbiddenException('Too many wrong tries. Wait 5 minutes.');
    const user = await this.prisma.user.findUnique({
      where: { username: dto.username.trim() },
      select: { username: true, password: true, isActive: true },
    });
    if (!user?.isActive || !(await bcrypt.compare(dto.password, user.password))) {
      this.failedTry(fk);
      throw new UnauthorizedException('Wrong username or password');
    }
    this.loginFails.delete(fk);
    return { ok: true, username: user.username, minutes: STAFF_UNLOCK_MINUTES };
  }

  // ─── Devices: automatic setup ───────────────────────────────────────────

  private async loadDevices() {
    if (!this.devices) {
      try {
        this.devices = JSON.parse((await this.setting(DEVICES_SETTING))?.value || '{}');
      } catch {
        this.devices = {};
      }
    }
    return this.devices!;
  }

  private saveDevices() {
    return this.saveSetting(DEVICES_SETTING, JSON.stringify(this.devices ?? {}));
  }

  /**
   * A newly installed agent introduces itself with a random device id and the PC's Windows name.
   * It is listed in the CRM until staff give it a PC; only then does it get the agent key.
   */
  async register(dto: AgentRegisterDto, ip: string | null) {
    const devices = await this.loadDevices();
    const hostname = dto.hostname.trim() || 'PC';
    this.deviceSeen.set(dto.deviceId, { at: Date.now(), ip });
    let d = devices[dto.deviceId];
    if (!d) {
      const pending = Object.entries(devices)
        .filter(([, v]) => !v.machineId)
        .sort(([, a], [, b]) => a.firstSeen.localeCompare(b.firstSeen));
      for (const [id] of pending.slice(0, Math.max(0, pending.length - MAX_PENDING_DEVICES + 1))) delete devices[id];
      d = devices[dto.deviceId] = { hostname, firstSeen: new Date().toISOString() };
      await this.saveDevices();
    } else if (d.hostname !== hostname) {
      d.hostname = hostname;
      await this.saveDevices();
    }
    if (!d.machineId || !d.pcNumber) return { status: 'pending' as const };
    const machine = await this.prisma.machine.findUnique({ where: { id: d.machineId }, select: { name: true } });
    return {
      status: 'assigned' as const,
      key: await this.agentKey(),
      machineId: d.machineId,
      pcNumber: d.pcNumber,
      machineName: machine?.name ?? '',
    };
  }

  /** Called on each poll that carries a device id; returns the PC staff assigned (null: none). */
  private async trackDevice(dto: AgentPollDto, ip: string | null) {
    const id = dto.deviceId!;
    const devices = await this.loadDevices();
    this.deviceSeen.set(id, { at: Date.now(), ip });
    let d = devices[id];
    if (!d) {
      // An agent set up by hand before automatic setup: keep the PC it already uses
      d = devices[id] = { hostname: dto.hostname?.trim() || 'PC', machineId: dto.machineId, pcNumber: dto.pcNumber.trim(), firstSeen: new Date().toISOString() };
      await this.saveDevices();
    } else if (dto.hostname && d.hostname !== dto.hostname.trim()) {
      d.hostname = dto.hostname.trim();
      await this.saveDevices();
    }
    if (!d.machineId || !d.pcNumber) return null;
    const same = d.machineId === dto.machineId;
    const machineName = same ? null : (await this.prisma.machine.findUnique({ where: { id: d.machineId }, select: { name: true } }))?.name;
    return { machineId: d.machineId, pcNumber: d.pcNumber, ...(machineName != null && { machineName }) };
  }

  async listDevices() {
    const [devices, machines] = await Promise.all([this.loadDevices(), this.pcMachines()]);
    const now = Date.now();
    return Object.entries(devices)
      .map(([deviceId, d]) => {
        const seen = this.deviceSeen.get(deviceId);
        return {
          deviceId,
          hostname: d.hostname,
          ip: seen?.ip?.replace(/^::ffff:/, '') ?? null,
          online: !!seen && now - seen.at < ONLINE_MS,
          lastSeen: seen ? new Date(seen.at).toISOString() : null,
          firstSeen: d.firstSeen,
          machineId: d.machineId ?? null,
          machineName: machines.find((m) => m.id === d.machineId)?.name ?? null,
          pcNumber: d.pcNumber ?? null,
        };
      })
      .sort((a, b) => Number(!!a.machineId) - Number(!!b.machineId) || a.hostname.localeCompare(b.hostname));
  }

  /** Gives a device a PC; whichever device had that PC loses it (and goes back to waiting). */
  async assignDevice(dto: AssignDeviceDto) {
    const devices = await this.loadDevices();
    const d = devices[dto.deviceId];
    if (!d) throw new BadRequestException('That PC is no longer listed. Refresh the page.');
    if (!(await this.pcMachines()).some((m) => m.id === dto.machineId))
      throw new BadRequestException('Pick a PC category');
    const pc = dto.pcNumber.trim();
    if (!pc) throw new BadRequestException('Enter a PC number');
    // Only the owner's list in Settings is binding; numbers guessed from history can miss a PC never used yet
    const { numbers, source } = await this.machines.getPcs(dto.machineId);
    if (source === 'settings' && !numbers.includes(pc))
      throw new BadRequestException(`PC ${pc} isn't in that category's PC numbers (Settings)`);
    for (const [id, other] of Object.entries(devices)) {
      if (id !== dto.deviceId && other.machineId === dto.machineId && other.pcNumber === pc) {
        delete other.machineId;
        delete other.pcNumber;
      }
    }
    d.machineId = dto.machineId;
    d.pcNumber = pc;
    await this.saveDevices();
    return { ok: true };
  }

  /** Drops a device from the list (e.g. a PC that was replaced). One still running shows up again. */
  async forgetDevice(dto: DeviceDto) {
    const devices = await this.loadDevices();
    delete devices[dto.deviceId];
    this.deviceSeen.delete(dto.deviceId);
    await this.saveDevices();
    return { ok: true };
  }

  // ─── Downloads ──────────────────────────────────────────────────────────

  private downloadsAllowed(key: string, entry: { id: string } | null) {
    const id = this.downloads.get(key);
    if (id && id !== entry?.id) this.downloads.delete(key);
    return !!entry && id === entry.id;
  }

  /** Lets the customer on this PC download files until their session ends. */
  async setDownloads(dto: DownloadsDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    if (!dto.allow) {
      this.downloads.delete(key);
      return { ok: true };
    }
    const entry = await this.runningOn(dto.machineId, dto.pcNumber);
    if (!entry) throw new BadRequestException('Start a session on this PC first');
    this.downloads.set(key, entry.id);
    return { ok: true };
  }

  // ─── Time requests from the lock screen ─────────────────────────────────

  private openRequest(key: string, now = Date.now()) {
    const r = this.requests.get(key);
    if (r && now - r.at > REQUEST_TTL_MS) this.requests.delete(key);
    return this.requests.get(key) ?? null;
  }

  async requestTime(dto: TimeRequestDto) {
    if (!(await this.settings.get()).pcControl)
      throw new ForbiddenException('PC control is turned off. Ask at the counter.');
    await this.machineOrThrow(dto.machineId);
    if (await this.runningOn(dto.machineId, dto.pcNumber))
      throw new BadRequestException('This PC already has a session');
    this.requests.set(unitKey(dto.machineId, dto.pcNumber), {
      minutes: dto.minutes,
      name: dto.name?.trim() || null,
      at: Date.now(),
    });
    return { ok: true };
  }

  cancelRequest(dto: AgentUnitDto) {
    this.requests.delete(unitKey(dto.machineId, dto.pcNumber));
    return { ok: true };
  }

  /** Waiting requests, oldest first; one whose session has started is dropped. */
  async pendingRequests() {
    if (!this.requests.size) return [];
    const machines = await this.pcMachines();
    const running = await this.runningEntries(machines.map((m) => m.id));
    const now = Date.now();
    const list: { machineId: string; machineName: string; pcNumber: string; minutes: number; name: string | null; at: string }[] = [];
    for (const key of [...this.requests.keys()]) {
      const r = this.openRequest(key, now);
      const cut = key.indexOf(':');
      const machineId = key.slice(0, cut);
      const pcNumber = key.slice(cut + 1);
      const machine = machines.find((m) => m.id === machineId);
      const started = running.some(
        (e) => e.machineId === machineId && (e.pcNumber ?? '').trim() === pcNumber,
      );
      if (!r || !machine || started) {
        this.requests.delete(key);
        continue;
      }
      list.push({ machineId, machineName: machine.name, pcNumber, minutes: r.minutes, name: r.name, at: new Date(r.at).toISOString() });
    }
    return list.sort((a, b) => a.at.localeCompare(b.at));
  }

  declineRequest(dto: AgentUnitDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    // The lock screen shows counter messages, so the customer sees the answer
    if (this.requests.delete(key))
      this.addChat(key, 'staff', 'The counter declined your request. Please ask at the counter.');
    return { ok: true };
  }

  // ─── Theft and hardware watch ───────────────────────────────────────────

  private async loadParts() {
    this.parts ??= JSON.parse((await this.setting(PARTS_SETTING))?.value ?? '{}') as NonNullable<typeof this.parts>;
    return this.parts;
  }

  private async loadAlerts() {
    this.alerts ??= JSON.parse((await this.setting(ALERTS_SETTING))?.value ?? '[]') as PcAlert[];
    return this.alerts;
  }

  private saveAlerts() {
    return this.saveSetting(ALERTS_SETTING, JSON.stringify(this.alerts ?? []));
  }

  /**
   * Compares what the agent reports with what this PC had before. Unplugged devices raise an alert at once
   * (not while staff have it in maintenance); a hardware change raises one alert until staff accept it.
   */
  private async watchParts(key: string, dto: AgentPollDto, entry: { customer: { name: string } | null } | null, maintenance: boolean) {
    const hardware = cleanHardware(dto.hardware);
    const peripherals = cleanPeripherals(dto.peripherals);
    if (!hardware && !peripherals) return;
    const all = await this.loadParts();
    const known = all[key] ?? {};
    let changed = false;

    if (hardware) {
      if (!known.hardware) {
        known.hardware = hardware;
        changed = true;
      } else {
        const lines = hardwareChanges(known.hardware, hardware);
        const alerts = await this.loadAlerts();
        const open = alerts.find((a) => a.key === key && a.kind === 'hardware');
        if (lines.length && open?.lines.join() !== lines.join()) {
          await this.raise(key, dto, 'hardware', lines, entry, hardware);
        } else if (!lines.length && open) {
          // Put back as it was
          this.alerts = alerts.filter((a) => a !== open);
          await this.saveAlerts();
        }
      }
    }

    if (peripherals && JSON.stringify(peripherals) !== JSON.stringify(known.peripherals)) {
      const lost = known.peripherals ? unplugged(known.peripherals, peripherals) : [];
      if (lost.length && !maintenance) await this.raise(key, dto, 'peripheral', lost, entry);
      known.peripherals = peripherals;
      changed = true;
    }

    if (changed) {
      all[key] = known;
      await this.saveSetting(PARTS_SETTING, JSON.stringify(all));
    }
  }

  private async raise(key: string, unit: AgentUnitDto, kind: PcAlert['kind'], lines: string[], entry: { customer: { name: string } | null } | null, hardware?: Hardware) {
    let context: string | null = null;
    if (entry) context = `during ${entry.customer?.name ?? 'a customer'}'s session`;
    else {
      const last = await this.prisma.entry.findFirst({
        where: { machineId: unit.machineId, pcNumber: unit.pcNumber, isDeleted: false, endTime: { gte: new Date(Date.now() - AFTER_SESSION_MS) } },
        orderBy: { endTime: 'desc' },
        select: { endTime: true, customer: { select: { name: true } } },
      });
      if (last?.endTime) context = `after ${last.customer?.name ?? 'a customer'}'s session (ended ${hhmm(last.endTime)})`;
    }
    const alerts = (await this.loadAlerts()).filter((a) => !(kind === 'hardware' && a.key === key && a.kind === 'hardware'));
    alerts.push({ id: randomBytes(6).toString('hex'), key, kind, lines, context, at: new Date().toISOString(), hardware });
    this.alerts = alerts.slice(-MAX_ALERTS);
    await this.saveAlerts();
  }

  /** Open alerts, newest first, with the PC's category name */
  async listAlerts() {
    const [alerts, machines] = await Promise.all([this.loadAlerts(), this.pcMachines()]);
    return alerts
      .map(({ hardware: _hw, ...a }) => {
        const cut = a.key.indexOf(':');
        const machineId = a.key.slice(0, cut);
        return { ...a, machineId, pcNumber: a.key.slice(cut + 1), machineName: machines.find((m) => m.id === machineId)?.name ?? null };
      })
      .reverse();
  }

  /** Dismissing a hardware alert accepts the PC's new parts as normal. */
  async dismissAlert(dto: AlertIdDto) {
    const alerts = await this.loadAlerts();
    const alert = alerts.find((a) => a.id === dto.id);
    if (!alert) return { ok: true };
    if (alert.hardware) {
      const all = await this.loadParts();
      all[alert.key] = { ...all[alert.key], hardware: alert.hardware };
      await this.saveSetting(PARTS_SETTING, JSON.stringify(all));
    }
    this.alerts = alerts.filter((a) => a !== alert);
    await this.saveAlerts();
    return { ok: true };
  }

  // ─── Snack orders from the PC ───────────────────────────────────────────

  /** A waiting order, dropped once it expires or its session is over */
  private openOrder(key: string, entryId: string | null, now = Date.now()) {
    const o = this.orders.get(key);
    if (o && (now - o.at > ORDER_TTL_MS || o.entryId !== entryId)) this.orders.delete(key);
    return this.orders.get(key) ?? null;
  }

  async menu() {
    const [{ pcControl }, options] = await Promise.all([this.settings.get(), this.options()]);
    if (!pcControl || !options.snackOrders) return [];
    return this.prisma.product.findMany({
      where: { isActive: true },
      select: { id: true, name: true, category: true, price: true, stock: true },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
  }

  async placeOrder(dto: OrderDto) {
    const [{ pcControl }, options] = await Promise.all([this.settings.get(), this.options()]);
    if (!pcControl || !options.snackOrders) throw new ForbiddenException('Ordering from the PC is turned off. Ask at the counter.');
    const entry = await this.runningOn(dto.machineId, dto.pcNumber);
    if (!entry) throw new BadRequestException('Start a session first');
    const key = unitKey(dto.machineId, dto.pcNumber);
    if (this.openOrder(key, entry.id)) throw new BadRequestException('Your last order is still waiting. Cancel it to change it.');
    const products = await this.prisma.product.findMany({ where: { id: { in: dto.items.map((i) => i.productId) }, isActive: true } });
    const items = dto.items.map((i) => {
      const p = products.find((x) => x.id === i.productId);
      if (!p) throw new BadRequestException('An item is no longer on the menu. Open the menu again.');
      return { productId: p.id, name: p.name, price: p.price, quantity: i.quantity };
    });
    this.orders.set(key, { entryId: entry.id, customerName: entry.customer?.name ?? null, items, at: Date.now() });
    return { ok: true };
  }

  cancelOrder(dto: AgentUnitDto) {
    this.orders.delete(unitKey(dto.machineId, dto.pcNumber));
    return { ok: true };
  }

  /** Waiting orders, oldest first */
  async pendingOrders() {
    if (!this.orders.size) return [];
    const machines = await this.pcMachines();
    const running = await this.runningEntries(machines.map((m) => m.id));
    const now = Date.now();
    const list: { machineId: string; machineName: string; pcNumber: string; customerName: string | null; items: SnackOrder['items']; total: number; at: string }[] = [];
    for (const key of [...this.orders.keys()]) {
      const cut = key.indexOf(':');
      const machineId = key.slice(0, cut);
      const pcNumber = key.slice(cut + 1);
      const entry = running.find((e) => e.machineId === machineId && (e.pcNumber ?? '').trim() === pcNumber);
      const o = this.openOrder(key, entry?.id ?? null, now);
      const machine = machines.find((m) => m.id === machineId);
      if (!o || !machine) continue;
      list.push({
        machineId,
        machineName: machine.name,
        pcNumber,
        customerName: o.customerName,
        items: o.items,
        total: o.items.reduce((n, i) => n + i.price * i.quantity, 0),
        at: new Date(o.at).toISOString(),
      });
    }
    return list.sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Adds the order to the session's snacks (stock and bill follow, as when staff add items) */
  async acceptOrder(dto: AgentUnitDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    const entry = await this.runningOn(dto.machineId, dto.pcNumber);
    const order = this.openOrder(key, entry?.id ?? null);
    if (!order || !entry) throw new BadRequestException('That order is gone: the session ended or the customer cancelled it.');
    const current = await this.prisma.entryItem.findMany({ where: { entryId: entry.id } });
    const inputs = [
      ...current.map((i) => (i.productId ? { productId: i.productId, quantity: i.quantity } : { name: i.name, unitPrice: i.unitPrice, quantity: i.quantity })),
      ...order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
    ] as EntryItemInputDto[];
    await this.entries.setItems(entry.id, inputs);
    this.orders.delete(key);
    const list = order.items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
    this.addChat(key, 'staff', `Your order is on its way: ${list}. Added to your bill.`);
    return { ok: true };
  }

  declineOrder(dto: AgentUnitDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    if (this.orders.delete(key)) this.addChat(key, 'staff', "Sorry, we can't bring that order right now. Please ask at the counter.");
    return { ok: true };
  }

  private enqueue(key: string, type: QueuedType, text?: string) {
    const list = this.queue.get(key) ?? [];
    list.push({
      id: randomBytes(6).toString('hex'),
      type,
      text: text?.trim() || undefined,
      at: Date.now(),
    });
    this.queue.set(key, list);
  }

  chatFromStaff(dto: ChatDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    this.addChat(key, 'staff', dto.text);
    this.unread.delete(key);
    return { ok: true };
  }

  markRead(dto: AgentUnitDto) {
    this.unread.delete(unitKey(dto.machineId, dto.pcNumber));
    return { ok: true };
  }

  /** Latest screen frame; asking keeps the agent sending them. */
  viewFrame(dto: FrameQueryDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    // Input left over from an earlier viewer must not fire when a new one opens
    if (!this.isWatched(key)) this.inputs.delete(key);
    this.watchers.set(key, {
      until: Date.now() + WATCH_MS,
      control: !!dto.control,
    });
    return this.frames.get(key) ?? null;
  }

  input(dto: PcInputDto) {
    const key = unitKey(dto.machineId, dto.pcNumber);
    if (!this.isWatched(key) || !this.watchers.get(key)?.control)
      throw new BadRequestException('Open remote control first');
    const list = [...(this.inputs.get(key) ?? []), ...inputEvents(dto.events)];
    this.inputs.set(key, list.slice(-300));
    return { ok: true };
  }

  /** Addresses the agents can use to reach this PC. */
  addresses(): string[] {
    return Object.values(networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i!.address);
  }

  // ─── Power schedule ─────────────────────────────────────────────────────

  @Cron(CronExpression.EVERY_MINUTE)
  async powerSchedule(now = new Date()) {
    const [{ pcControl }, options] = await Promise.all([
      this.settings.get(),
      this.options(),
    ]);
    if (!pcControl) return;
    const time = hhmm(now);
    const at = now.getTime();
    if (options.wakeAt === time || options.updatesAt === time)
      await wake(Object.values(await this.loadMacs()));
    if (options.updatesAt === time) this.updateRun = { startedAt: at, sent: new Set() };

    // Only PCs nobody is using: a running session or maintenance keeps its PC on
    const free = async () => {
      const { machines } = await this.list();
      return machines.flatMap((m) => m.pcs.filter((pc) => pc.online && pc.state === 'locked').map((pc) => unitKey(m.machineId, pc.pcNumber)));
    };
    if (options.shutdownAt === time) for (const key of await free()) this.enqueue(key, 'shutdown');
    if (options.restartAt === time) for (const key of await free()) this.enqueue(key, 'restart');

    const run = this.updateRun;
    if (run && at - run.startedAt < UPDATE_SEND_MS) {
      for (const key of await free()) {
        if (run.sent.has(key)) continue;
        run.sent.add(key);
        this.enqueue(key, 'updates');
      }
    } else if (run && at - run.startedAt >= UPDATE_RUN_MS) {
      const stillFree = new Set(await free());
      for (const key of run.sent) if (stillFree.has(key)) this.enqueue(key, 'shutdown');
      this.updateRun = null;
    }

    const online = (key: string) => at - (this.seen.get(key)?.at ?? 0) < ONLINE_MS;
    for (const key of idleToShutDown(this.freeSince, online, at, options.idleShutdownMinutes)) {
      this.freeSince.delete(key);
      this.enqueue(key, 'shutdown');
    }
  }
}

@Injectable()
export class AgentKeyGuard implements CanActivate {
  constructor(private agents: PcAgentsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    if (await this.agents.isValidKey(req.header('x-agent-key'))) return true;
    throw new UnauthorizedException(
      'Wrong agent key. Copy it from Settings → PC control in the CRM.',
    );
  }
}

/** First contact from a newly installed agent: it has no key until staff give it a PC in the CRM. */
@ApiTags('PC agents')
@Public()
@Controller('agent')
export class AgentPairingController {
  constructor(private readonly agents: PcAgentsService) {}

  @Get('hello')
  @ApiOperation({ summary: 'Lets agents find the CRM on the café network' })
  hello() {
    return { app: 'sgh-crm' };
  }

  @Post('register')
  @ApiOperation({ summary: 'A new agent introduces itself; answers with its PC and key once staff assign one' })
  register(@Body() dto: AgentRegisterDto, @Req() req: Request) {
    return this.agents.register(dto, req.socket.remoteAddress ?? null);
  }
}

/** Called by the SGH PC agent on each gaming PC, over the café network. */
@ApiTags('PC agents')
@Public()
@UseGuards(AgentKeyGuard)
@Controller('agent')
export class AgentController {
  constructor(private readonly agents: PcAgentsService) {}

  @Get('setup')
  @ApiOperation({
    summary: 'Machines and PC numbers for an agent being set up',
  })
  setup() {
    return this.agents.setup();
  }

  @Post('poll')
  @ApiOperation({
    summary: 'Heartbeat with health stats; returns what this PC should do',
  })
  poll(@Body() dto: AgentPollDto, @Req() req: Request) {
    return this.agents.poll(dto, req.socket.remoteAddress ?? null);
  }

  /** Raw JPEG body (see main.ts); the PC is named in headers */
  @Post('frame')
  @ApiOperation({
    summary: 'Screen frame while staff watch; returns remote-control input',
  })
  frame(@Req() req: Request) {
    const machineId = String(req.header('x-machine-id') ?? '').slice(0, 40);
    const pcNumber = String(req.header('x-pc-number') ?? '').slice(0, 20);
    if (!machineId || !pcNumber)
      throw new BadRequestException(
        'x-machine-id and x-pc-number are required',
      );
    return this.agents.frame(machineId, pcNumber, req.body as Buffer);
  }

  @Post('login')
  @ApiOperation({
    summary:
      'Customer logs in on the PC with phone + PIN and plays from their wallet',
  })
  login(@Body() dto: AgentLoginDto) {
    return this.agents.login(dto);
  }

  @Post('logout')
  @ApiOperation({ summary: 'Customer ends their wallet session on the PC' })
  logout(@Body() dto: AgentUnitDto) {
    return this.agents.logout(dto);
  }

  @Post('chat')
  @ApiOperation({
    summary: 'Message from the customer at the PC to the counter',
  })
  chat(@Body() dto: ChatDto) {
    return this.agents.chatFromPc(dto);
  }

  @Post('request')
  @ApiOperation({ summary: 'Customer asks the counter for 30, 60 or 120 minutes from the lock screen' })
  request(@Body() dto: TimeRequestDto) {
    return this.agents.requestTime(dto);
  }

  @Post('request/cancel')
  @ApiOperation({ summary: 'Customer withdraws their time request' })
  cancelRequest(@Body() dto: AgentUnitDto) {
    return this.agents.cancelRequest(dto);
  }

  @Get('menu')
  @ApiOperation({ summary: 'Snacks and drinks the customer can order from the PC' })
  menu() {
    return this.agents.menu();
  }

  @Post('order')
  @ApiOperation({ summary: 'Customer orders snacks from the PC; staff accept it in the CRM' })
  order(@Body() dto: OrderDto) {
    return this.agents.placeOrder(dto);
  }

  @Post('order/cancel')
  @ApiOperation({ summary: 'Customer cancels their waiting order' })
  cancelOrder(@Body() dto: AgentUnitDto) {
    return this.agents.cancelOrder(dto);
  }

  @Post('staff-login')
  @ApiOperation({ summary: 'Staff unlock the PC for 30 minutes with their CRM login' })
  staffLogin(@Body() dto: StaffLoginDto) {
    return this.agents.staffLogin(dto);
  }
}

@ApiTags('PC agents')
@ApiBearerAuth()
@Controller('pc-agents')
export class PcAgentsController {
  constructor(private readonly agents: PcAgentsService) {}

  @Get()
  @ApiOperation({
    summary: 'Every PC with its agent status, health, chat and session',
  })
  list() {
    return this.agents.list();
  }

  @Post('command')
  @ApiOperation({
    summary:
      'Shut down, restart, wake, message, close apps, clean up or unlock a PC',
  })
  command(@Body() dto: PcCommandDto) {
    return this.agents.command(dto);
  }

  @Post('swap')
  @ApiOperation({ summary: 'Move a session to another PC, swapping if that PC is in use' })
  swap(@Body() dto: SwapPcDto) {
    return this.agents.swap(dto);
  }

  @Post('chat')
  @ApiOperation({ summary: 'Reply to a PC from the counter' })
  chat(@Body() dto: ChatDto) {
    return this.agents.chatFromStaff(dto);
  }

  @Get('devices')
  @ApiOperation({ summary: 'Installed agents by PC name, with the PC each was given' })
  devices() {
    return this.agents.listDevices();
  }

  @Post('devices/assign')
  @ApiOperation({ summary: 'Give an installed agent its category and PC number' })
  assignDevice(@Body() dto: AssignDeviceDto) {
    return this.agents.assignDevice(dto);
  }

  @Post('devices/forget')
  @ApiOperation({ summary: 'Remove an agent from the list' })
  forgetDevice(@Body() dto: DeviceDto) {
    return this.agents.forgetDevice(dto);
  }

  @Post('downloads')
  @ApiOperation({ summary: 'Allow or stop downloads on a PC for the current session' })
  downloads(@Body() dto: DownloadsDto) {
    return this.agents.setDownloads(dto);
  }

  @Get('requests')
  @ApiOperation({ summary: 'Time requests waiting from PC lock screens' })
  requests() {
    return this.agents.pendingRequests();
  }

  @Post('requests/decline')
  @ApiOperation({ summary: 'Turn down a time request; the PC is told' })
  declineRequest(@Body() dto: AgentUnitDto) {
    return this.agents.declineRequest(dto);
  }

  @Get('orders')
  @ApiOperation({ summary: 'Snack orders waiting from PCs' })
  orders() {
    return this.agents.pendingOrders();
  }

  @Post('orders/accept')
  @ApiOperation({ summary: 'Add a PC snack order to its session bill' })
  acceptOrder(@Body() dto: AgentUnitDto) {
    return this.agents.acceptOrder(dto);
  }

  @Post('orders/decline')
  @ApiOperation({ summary: 'Turn down a PC snack order; the PC is told' })
  declineOrder(@Body() dto: AgentUnitDto) {
    return this.agents.declineOrder(dto);
  }

  @Get('alerts')
  @ApiOperation({ summary: 'Unplugged devices and hardware changes on PCs' })
  alerts() {
    return this.agents.listAlerts();
  }

  @Post('alerts/dismiss')
  @ApiOperation({ summary: 'Dismiss an alert; for a hardware change, accept the new parts as normal' })
  dismissAlert(@Body() dto: AlertIdDto) {
    return this.agents.dismissAlert(dto);
  }

  @Post('chat/read')
  @ApiOperation({ summary: 'Mark a PC chat as read' })
  read(@Body() dto: AgentUnitDto) {
    return this.agents.markRead(dto);
  }

  @Get('frame')
  @ApiOperation({
    summary: 'Latest screen of a PC (JPEG); 204 until the first frame arrives',
  })
  frame(@Query() dto: FrameQueryDto, @Res() res: Response) {
    const frame = this.agents.viewFrame(dto);
    if (!frame) return res.status(204).end();
    res.setHeader('x-frame-at', String(frame.at));
    res.setHeader('cache-control', 'no-store');
    return res.type('jpeg').send(frame.jpeg);
  }

  @Post('input')
  @ApiOperation({
    summary: 'Mouse and keyboard input for a PC under remote control',
  })
  input(@Body() dto: PcInputDto) {
    return this.agents.input(dto);
  }

  @Get('to-collect')
  @ApiOperation({ summary: 'PC-login sessions that ended with money still to collect at the counter' })
  toCollect() {
    return this.agents.toCollect();
  }

  @Get('options')
  @ApiOperation({
    summary:
      'Game launcher, blocked apps, clean-up, power schedule and wallet login',
  })
  options() {
    return this.agents.options();
  }

  @OwnerOnly()
  @Put('options')
  @ApiOperation({ summary: 'Save PC options' })
  saveOptions(@Body() dto: PcOptionsDto) {
    return this.agents.saveOptions(dto);
  }

  @OwnerOnly()
  @Get('settings')
  @ApiOperation({ summary: 'CRM address and agent key, for setting up agents' })
  async settings() {
    return {
      addresses: this.agents.addresses(),
      port: Number(process.env.PORT) || 3000,
      agentKey: await this.agents.agentKey(),
    };
  }

  @OwnerOnly()
  @Post('settings/rotate-key')
  @ApiOperation({
    summary: 'New agent key; every agent must be given it again',
  })
  async rotateKey() {
    return { agentKey: await this.agents.rotateKey() };
  }
}

@Module({
  imports: [MachinesModule, SettingsModule, EntriesModule, WalletModule, MembershipsModule],
  controllers: [AgentPairingController, AgentController, PcAgentsController],
  providers: [PcAgentsService, AgentKeyGuard, PrismaService],
})
export class PcAgentsModule {}
