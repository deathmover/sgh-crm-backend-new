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
} from 'class-validator';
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

const KEY_SETTING = 'pc_agent_key';
const OPTIONS_SETTING = 'pc_options';
const MACS_SETTING = 'pc_macs';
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
] as const;
type CommandType = (typeof COMMAND_TYPES)[number];
type QueuedType = Exclude<CommandType, 'maintenance' | 'wake'>;

export class AgentPollDto {
  @IsString() @MaxLength(40) machineId: string;
  @IsString() @MaxLength(20) pcNumber: string;
  @IsOptional() @IsString() @MaxLength(20) version?: string;
  /** Health numbers; cleaned by pcStats() */
  @IsOptional() @IsObject() stats?: Record<string, unknown>;
}

export class AgentUnitDto {
  @IsString() @MaxLength(40) machineId: string;
  @IsString() @MaxLength(20) pcNumber: string;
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
  // Wake-on-LAN needs the MAC while the PC is off, so these are kept in system_settings
  private macs: Record<string, string> | null = null;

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
      walletLogin: dto.walletLogin,
      payLater: dto.payLater,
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

    return {
      ...pcState(
        pcControl,
        entry as RunningEntry | null,
        this.maintenance.get(key),
        now,
      ),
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
      },
      watch: pcControl && this.isWatched(key, now),
      chat: (this.chats.get(key) ?? []).slice(-20),
      request: request && {
        minutes: request.minutes,
        at: new Date(request.at).toISOString(),
      },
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
    const [{ pcControl }, machines, macs] = await Promise.all([
      this.settings.get(),
      this.pcMachines(),
      this.loadMacs(),
    ]);
    const running = await this.runningEntries(machines.map((m) => m.id));
    const now = Date.now();

    const groups = await Promise.all(
      machines.map(async (m) => {
        const numbers = (await this.machines.getPcs(m.id)).numbers;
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
              canWake: !!macs[key],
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
    if (options.wakeAt === time)
      await wake(Object.values(await this.loadMacs()));
    if (options.shutdownAt === time) {
      // Only PCs nobody is using: a running session or maintenance keeps its PC on
      const { machines } = await this.list();
      for (const m of machines) {
        for (const pc of m.pcs) {
          if (pc.online && pc.state === 'locked')
            this.enqueue(unitKey(m.machineId, pc.pcNumber), 'shutdown');
        }
      }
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
  controllers: [AgentController, PcAgentsController],
  providers: [PcAgentsService, AgentKeyGuard, PrismaService],
})
export class PcAgentsModule {}
