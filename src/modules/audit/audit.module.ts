import {
  CallHandler,
  Controller,
  ExecutionContext,
  Get,
  Injectable,
  Logger,
  Module,
  NestInterceptor,
  Query,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Observable, mergeMap } from 'rxjs';
import { PrismaService } from '../../config/database.config';
import { OwnerOnly } from '../../common/decorators/owner-only.decorator';

/** API resource → Prisma model, so the record can be read before and after a change. */
const MODELS: Record<string, string> = {
  entries: 'entry',
  customers: 'customer',
  bookings: 'booking',
  products: 'product',
  expenses: 'expense',
  'partner-profits': 'partnerProfit',
  'partner-loans': 'partnerLoan',
  'daily-balances': 'dailyBalance',
  users: 'user',
  machines: 'machine',
  'memberships/plans': 'membershipPlan',
  memberships: 'customerMembership',
};
// Logins, the PC agents' own polling and live screen/chat traffic aren't changes
const SKIP = [/^auth\/login$/, /^agent\//, /^pc-agents\/(input|chat|frame)/];
const SECRET = /password|pinhash|^pin$|secret|token|key$/i;
const MAX_BODY = 20_000;

export type AuditTarget = {
  entity: string;
  model?: string;
  id?: string;
  action: string;
};

/** Which record a request changes and what to call the change; null = not logged. */
export function auditTarget(
  method: string,
  url: string,
  id?: string,
): AuditTarget | null {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const path = url
    .split('?')[0]
    .replace(/^\/?(api\/v1\/)?/, '')
    .replace(/\/$/, '');
  if (SKIP.some((r) => r.test(path))) return null;
  const parts = path.split('/');
  const entity =
    parts[0] === 'memberships' && parts[1] === 'plans'
      ? 'memberships/plans'
      : parts[0];
  const rest = parts.slice(entity.split('/').length).filter((s) => s !== id);
  const last = rest[rest.length - 1];
  const action =
    method === 'DELETE'
      ? 'delete'
      : last === 'restore'
        ? 'restore'
        : (last ?? (method === 'POST' ? 'create' : 'update'));
  return { entity, model: MODELS[entity], id, action };
}

/** Plain fields only, secrets hidden. */
export function clean(value: unknown): any {
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== 'object' || value instanceof Date)
    return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET.test(k)) out[k] = '***';
    else if (v instanceof Date || v === null || typeof v !== 'object')
      out[k] = v;
    else if (
      Array.isArray(v) &&
      v.every((x) => x === null || typeof x !== 'object')
    )
      out[k] = v;
  }
  return out;
}

/** Fields whose value changed: { field: [old, new] }. */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (k === 'updatedAt') continue;
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      out[k] = [before[k] ?? null, after[k] ?? null];
  }
  return out;
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly log = new Logger('Audit');
  constructor(private prisma: PrismaService) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<any>> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const target = auditTarget(
      req.method,
      req.originalUrl ?? req.url,
      req.params?.id,
    );
    if (!target) return next.handle();
    const before = await this.find(target);
    return next.handle().pipe(
      mergeMap(async (res) => {
        // Never fail the user's action because the log couldn't be written
        await this.record(req, target, before, res).catch((e) =>
          this.log.error(`Audit write failed: ${e}`),
        );
        return res;
      }),
    );
  }

  private async find(t: AuditTarget) {
    if (!t.model || !t.id) return null;
    const row = await (this.prisma as any)[t.model]
      .findUnique({ where: { id: t.id } })
      .catch(() => null);
    return row ? clean(row) : null;
  }

  private async record(req: any, t: AuditTarget, before: any, res: any) {
    const after = await this.find(t);
    const changes: Record<string, unknown> = {};
    if (before && after) {
      const d = diff(before, after);
      if (Object.keys(d).length) changes.diff = d;
    }
    if (before && (t.action === 'delete' || !after)) changes.record = before;
    const created =
      !t.id && t.model && res && typeof res === 'object' ? clean(res) : null;
    if (created) changes.created = created;
    const body = clean(req.body);
    if (body && typeof body === 'object' && Object.keys(body).length)
      changes.body = body;
    if (!Object.keys(changes).length) return; // e.g. a save that changed nothing

    let json = JSON.stringify(changes);
    if (json.length > MAX_BODY) {
      delete changes.body;
      json = JSON.stringify({ ...changes, note: 'request too large to keep' });
    }
    const rec =
      after ?? before ?? (Array.isArray(created) ? created[0] : created);
    await this.prisma.auditLog.create({
      data: {
        username: req.user?.username ?? null,
        action: t.action,
        entity: t.entity,
        entityId: t.id ?? rec?.id ?? null,
        label: await this.label(rec),
        path: `${req.method} ${(req.originalUrl ?? req.url).split('?')[0]}`,
        changes: json,
      },
    });
  }

  /** Something a person recognises: the item's name, or the customer's name and PC. */
  private async label(rec: any): Promise<string | null> {
    if (!rec || typeof rec !== 'object') return null;
    let name: string | undefined =
      rec.name ?? rec.partnerName ?? rec.username ?? rec.category;
    if (!name && rec.customerId) {
      const c = await this.prisma.customer.findUnique({
        where: { id: rec.customerId },
        select: { name: true },
      });
      name = c?.name;
    }
    if (name && rec.pcNumber) name += ` · PC ${rec.pcNumber}`;
    return name ?? null;
  }
}

@ApiTags('Audit log')
@ApiBearerAuth()
@OwnerOnly()
@Controller('audit-logs')
export class AuditController {
  constructor(private prisma: PrismaService) {}

  @Get()
  async list(
    @Query('entity') entity?: string,
    @Query('action') action?: string,
    @Query('search') search?: string,
    @Query('page') page = '1',
  ) {
    const take = 50;
    const p = Math.max(1, Number(page) || 1);
    const where: any = {
      ...(entity && { entity }),
      ...(action && { action }),
      ...(search && {
        OR: [
          { label: { contains: search } },
          { username: { contains: search } },
          { entityId: search },
        ],
      }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * take,
        take,
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({
        ...r,
        changes: r.changes ? JSON.parse(r.changes) : null,
      })),
      meta: {
        total,
        page: p,
        totalPages: Math.max(1, Math.ceil(total / take)),
      },
    };
  }
}

@Module({
  controllers: [AuditController],
  providers: [
    PrismaService,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
})
export class AuditModule {}
