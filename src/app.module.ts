import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaService } from './config/database.config';
import { AuthModule } from './modules/auth/auth.module';
import { CustomersModule } from './modules/customers/customers.module';
import { MachinesModule } from './modules/machines/machines.module';
import { EntriesModule } from './modules/entries/entries.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { MembershipsModule } from './modules/memberships/memberships.module';
import { BookingsModule } from './modules/bookings/bookings.module';
import { DailyBalancesModule } from './modules/daily-balances/daily-balances.module';
import { PartnerProfitsModule } from './modules/partner-profits/partner-profits.module';
import { PartnerLoansModule } from './modules/partner-loans/partner-loans.module';
import { ProductsModule } from './modules/products/products.module';
import { SettingsModule } from './modules/settings/settings.module';
import { ReportsModule } from './modules/reports/reports.module';
import { BackupsModule } from './modules/backups/backups.module';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';
import { OwnerOnlyGuard } from './modules/auth/guards/owner-only.guard';
import { UsersModule } from './modules/users/users.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { PcAgentsModule } from './modules/pc-agents/pc-agents.module';
import { AuditModule } from './modules/audit/audit.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    AuthModule,
    CustomersModule,
    MachinesModule,
    EntriesModule,
    AnalyticsModule,
    ExpensesModule,
    MembershipsModule,
    BookingsModule,
    DailyBalancesModule,
    PartnerProfitsModule,
    PartnerLoansModule,
    ProductsModule,
    SettingsModule,
    ReportsModule,
    BackupsModule,
    UsersModule,
    PcAgentsModule,
    WalletModule,
    AuditModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    PrismaService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // After the JWT guard, so it can read the user's role
    {
      provide: APP_GUARD,
      useClass: OwnerOnlyGuard,
    },
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {}
