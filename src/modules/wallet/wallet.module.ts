import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, MaxLength, Min, ValidateIf } from 'class-validator';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../config/database.config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OwnerOnly } from '../../common/decorators/owner-only.decorator';
import { ToRupees } from '../../common/decorators/to-rupees.decorator';
import { MachinesModule } from '../machines/machines.module';
import { MachinesService } from '../machines/machines.service';
import { sessionCost, withHappyHour, type PricedMachine } from '../machines/pricing';
import { SettingsModule, SettingsService } from '../settings/settings.module';

type AuthUser = { username?: string } | undefined;

export class WalletMoneyDto {
  @Type(() => Number) @ToRupees() @IsInt() @Min(0) cashAmount: number;
  @Type(() => Number) @ToRupees() @IsInt() @Min(0) onlineAmount: number;
  @IsOptional() @IsString() @MaxLength(200) notes?: string;
}

export class WalletPinDto {
  /** 4–6 digits; null removes the PIN (no PC login) */
  @ValidateIf((o) => o.pin !== null)
  @Matches(/^\d{4,6}$/, { message: 'PIN must be 4 to 6 digits' })
  pin: string | null;
}

export class RedeemPointsDto {
  @Type(() => Number) @IsInt() @Min(1) points: number;
}

/** Longest stretch of play (30-minute steps, up to 12 h) a balance pays for. */
export function affordableMinutes(costFor: (minutes: number) => number, balance: number): number {
  let best = 0;
  for (let m = 30; m <= 720; m += 30) {
    if (costFor(m) > balance) break;
    best = m;
  }
  return best;
}

@Injectable()
export class WalletService {
  constructor(
    private prisma: PrismaService,
    private machines: MachinesService,
    private settings: SettingsService,
  ) {}

  private async customer(id: string) {
    const c = await this.prisma.customer.findUnique({
      where: { id },
      select: { id: true, name: true, walletBalance: true, loyaltyPoints: true, pinHash: true },
    });
    if (!c) throw new NotFoundException('Customer not found');
    return c;
  }

  async get(customerId: string) {
    const [c, { loyaltyEarnPer, loyaltyPointValue }, transactions] = await Promise.all([
      this.customer(customerId),
      this.settings.get(),
      this.prisma.walletTransaction.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 50 }),
    ]);
    return {
      balance: c.walletBalance,
      points: c.loyaltyPoints,
      pointsWorth: loyaltyEarnPer > 0 ? c.loyaltyPoints * loyaltyPointValue : 0,
      loyaltyOn: loyaltyEarnPer > 0,
      hasPin: !!c.pinHash,
      transactions,
    };
  }

  async topUp(customerId: string, dto: WalletMoneyDto, by?: string) {
    const amount = dto.cashAmount + dto.onlineAmount;
    if (amount <= 0) throw new BadRequestException('Enter an amount to add');
    await this.customer(customerId);
    await this.prisma.$transaction([
      this.prisma.customer.update({ where: { id: customerId }, data: { walletBalance: { increment: amount } } }),
      this.prisma.walletTransaction.create({
        data: { customerId, type: 'topup', amount, cashAmount: dto.cashAmount, onlineAmount: dto.onlineAmount, notes: dto.notes, createdBy: by },
      }),
    ]);
    await this.extendRunningLogin(customerId);
    return this.get(customerId);
  }

  /** Money handed back to the customer: leaves the wallet and the drawer. */
  async refund(customerId: string, dto: WalletMoneyDto, by?: string) {
    const amount = dto.cashAmount + dto.onlineAmount;
    const c = await this.customer(customerId);
    if (amount <= 0) throw new BadRequestException('Enter an amount to refund');
    if (amount > c.walletBalance) throw new BadRequestException(`Wallet has only ₹${c.walletBalance}`);
    await this.prisma.$transaction([
      this.prisma.customer.update({ where: { id: customerId }, data: { walletBalance: { decrement: amount } } }),
      this.prisma.walletTransaction.create({
        data: { customerId, type: 'refund', amount: -amount, cashAmount: -dto.cashAmount, onlineAmount: -dto.onlineAmount, notes: dto.notes, createdBy: by },
      }),
    ]);
    return this.get(customerId);
  }

  async setPin(customerId: string, pin: string | null) {
    await this.customer(customerId);
    await this.prisma.customer.update({
      where: { id: customerId },
      data: { pinHash: pin ? await bcrypt.hash(pin, 10) : null },
    });
    return this.get(customerId);
  }

  async redeemPoints(customerId: string, points: number, by?: string) {
    const [c, { loyaltyEarnPer, loyaltyPointValue }] = await Promise.all([this.customer(customerId), this.settings.get()]);
    if (!loyaltyEarnPer || !loyaltyPointValue) throw new BadRequestException('Loyalty points are turned off in Settings');
    if (points > c.loyaltyPoints) throw new BadRequestException(`Only ${c.loyaltyPoints} points available`);
    const amount = points * loyaltyPointValue;
    await this.prisma.$transaction([
      this.prisma.customer.update({
        where: { id: customerId },
        data: { loyaltyPoints: { decrement: points }, walletBalance: { increment: amount } },
      }),
      this.prisma.walletTransaction.create({ data: { customerId, type: 'points', amount, points, createdBy: by } }),
    ]);
    await this.extendRunningLogin(customerId);
    return this.get(customerId);
  }

  /** Play cost on a PC for `minutes`, with any happy hour at `start`. */
  async costFn(machineId: string, pcNumber: string, start: Date) {
    const machine = (await this.machines.findOne(machineId)) as unknown as PricedMachine;
    const deal = await this.machines.happyHourAt(start);
    return (minutes: number) => withHappyHour(sessionCost(machine, minutes, pcNumber), deal.percent, deal.cap);
  }

  /** Money added during a PC-login session buys more time on that session. */
  private async extendRunningLogin(customerId: string) {
    const entry = await this.prisma.entry.findFirst({
      // Membership-hour and pay-at-counter logins aren't timed by the wallet
      where: { customerId, walletLogin: true, membershipId: null, predefinedDuration: { not: null }, endTime: null, isDeleted: false },
      include: { customer: { select: { walletBalance: true } } },
    });
    if (!entry?.pcNumber) return;
    const cost = await this.costFn(entry.machineId, entry.pcNumber, entry.startTime);
    const minutes = affordableMinutes(cost, entry.customer.walletBalance);
    if (minutes > (entry.predefinedDuration ?? 0)) {
      await this.prisma.entry.update({ where: { id: entry.id }, data: { predefinedDuration: minutes } });
    }
  }
}

@ApiTags('Customers')
@ApiBearerAuth()
@Controller('customers/:id/wallet')
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get()
  @ApiOperation({ summary: 'Wallet balance, loyalty points and recent wallet history' })
  get(@Param('id') id: string) {
    return this.wallet.get(id);
  }

  @Post('topup')
  @ApiOperation({ summary: 'Add prepaid money (counted as collected today)' })
  topUp(@Param('id') id: string, @Body() dto: WalletMoneyDto, @CurrentUser() user: AuthUser) {
    return this.wallet.topUp(id, dto, user?.username);
  }

  @OwnerOnly()
  @Post('refund')
  @ApiOperation({ summary: 'Give wallet money back to the customer' })
  refund(@Param('id') id: string, @Body() dto: WalletMoneyDto, @CurrentUser() user: AuthUser) {
    return this.wallet.refund(id, dto, user?.username);
  }

  @Post('pin')
  @ApiOperation({ summary: 'Set or remove the PIN the customer logs in with on a PC' })
  setPin(@Param('id') id: string, @Body() dto: WalletPinDto) {
    return this.wallet.setPin(id, dto.pin);
  }

  @Post('redeem-points')
  @ApiOperation({ summary: 'Turn loyalty points into wallet money' })
  redeem(@Param('id') id: string, @Body() dto: RedeemPointsDto, @CurrentUser() user: AuthUser) {
    return this.wallet.redeemPoints(id, dto.points, user?.username);
  }
}

@Module({
  imports: [MachinesModule, SettingsModule],
  controllers: [WalletController],
  providers: [WalletService, PrismaService],
  exports: [WalletService],
})
export class WalletModule {}
