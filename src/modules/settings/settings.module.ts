import { Body, Controller, Get, Injectable, Module, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import type { HappyHour } from '../machines/pricing';
import { PrismaService } from '../../config/database.config';
import { OwnerOnly } from '../../common/decorators/owner-only.decorator';

// Café-level preferences stored in system_settings. Only these keys are exposed.
const KEYS = {
  cafeName: 'cafe_name',
  ownerWhatsapp: 'owner_whatsapp',
  monthlyTarget: 'monthly_target',
  pcControl: 'pc_control_enabled',
  happyHours: 'happy_hours',
  loyaltyEarnPer: 'loyalty_earn_per',
  loyaltyPointValue: 'loyalty_point_value',
} as const;

// Used until the owner number is saved from Settings (an explicit blank is respected)
const DEFAULT_OWNER_WHATSAPP = '917507004457';

/** monthlyTarget is a revenue goal in rupees; 0 means not set */
/** pcControl: PC agents lock and unlock gaming PCs (off until the owner turns it on) */
/** happyHours: % off play for sessions starting in a window */
/** loyaltyEarnPer: ₹ spent per point (0 = loyalty off); loyaltyPointValue: ₹ a point is worth when converted to wallet money */
export type CafeSettings = {
  cafeName: string;
  ownerWhatsapp: string;
  monthlyTarget: number;
  pcControl: boolean;
  happyHours: HappyHour[];
  loyaltyEarnPer: number;
  loyaltyPointValue: number;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class HappyHourDto implements HappyHour {
  @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) days: number[];
  @Matches(HHMM, { message: 'Times must be HH:MM' }) from: string;
  @Matches(HHMM, { message: 'Times must be HH:MM' }) to: string;
  @IsInt() @Min(0) @Max(100) percent: number;
  @IsOptional() @IsInt() @Min(1) @Max(100000) maxPrice?: number | null;
}

const parseJson = <T>(value: string | undefined, fallback: T): T => {
  try {
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
};

export class UpdateSettingsDto {
  @ApiPropertyOptional({ example: 'Shaukeens Gaming Hub' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  cafeName?: string;

  @ApiPropertyOptional({ example: '919876543210', description: 'With country code, digits only' })
  @IsOptional()
  @Matches(/^\d{0,15}$/, { message: 'WhatsApp number must be digits only, with country code (e.g. 919876543210)' })
  ownerWhatsapp?: string;

  @ApiPropertyOptional({ example: 300000, description: 'Monthly revenue goal in rupees (0 clears it)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  monthlyTarget?: number;

  @ApiPropertyOptional({ example: true, description: 'Lock gaming PCs until a session is started (needs the SGH PC agent on each PC)' })
  @IsOptional()
  @IsBoolean()
  pcControl?: boolean;

  @ApiPropertyOptional({ description: 'Happy-hour windows (% off play for sessions starting inside them)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => HappyHourDto)
  happyHours?: HappyHourDto[];

  @ApiPropertyOptional({ example: 20, description: 'Rupees spent per loyalty point; 0 turns loyalty off' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000)
  loyaltyEarnPer?: number;

  @ApiPropertyOptional({ example: 1, description: 'Rupees of wallet money one point converts to' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  loyaltyPointValue?: number;
}

@Injectable()
export class SettingsService {
  constructor(private prisma: PrismaService) {}

  async get(): Promise<CafeSettings> {
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: Object.values(KEYS) } } });
    const row = (key: string) => rows.find((r) => r.key === key);
    return {
      cafeName: row(KEYS.cafeName)?.value || 'SGH Gaming Hub',
      ownerWhatsapp: row(KEYS.ownerWhatsapp)?.value ?? DEFAULT_OWNER_WHATSAPP,
      monthlyTarget: Number(row(KEYS.monthlyTarget)?.value) || 0,
      pcControl: row(KEYS.pcControl)?.value === 'true',
      happyHours: parseJson<HappyHour[]>(row(KEYS.happyHours)?.value, []),
      loyaltyEarnPer: Number(row(KEYS.loyaltyEarnPer)?.value) || 0,
      loyaltyPointValue: Number(row(KEYS.loyaltyPointValue)?.value ?? 1) || 0,
    };
  }

  async update(dto: UpdateSettingsDto): Promise<CafeSettings> {
    for (const [field, key] of Object.entries(KEYS)) {
      const raw = dto[field as keyof UpdateSettingsDto];
      if (raw === undefined) continue;
      let value = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
      // A bare 10-digit number is Indian; wa.me needs the country code
      if (field === 'ownerWhatsapp' && /^\d{10}$/.test(value)) value = `91${value}`;
      await this.prisma.systemSetting.upsert({
        where: { key },
        create: { key, value: value.trim(), category: 'general' },
        update: { value: value.trim() },
      });
    }
    return this.get();
  }
}

@ApiTags('Settings')
@ApiBearerAuth()
@Controller('settings')
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Café settings (name, owner WhatsApp, monthly target)' })
  get() {
    return this.settingsService.get();
  }

  @OwnerOnly()

  @Patch()
  @ApiOperation({ summary: 'Update café settings' })
  update(@Body() dto: UpdateSettingsDto) {
    return this.settingsService.update(dto);
  }
}

@Module({
  controllers: [SettingsController],
  providers: [SettingsService, PrismaService],
  exports: [SettingsService],
})
export class SettingsModule {}
