import { Module } from '@nestjs/common';
import { MachinesService } from './machines.service';
import { MachinesController } from './machines.controller';
import { PrismaService } from '../../config/database.config';
import { SettingsModule } from '../settings/settings.module';

@Module({
  imports: [SettingsModule],
  controllers: [MachinesController],
  providers: [MachinesService, PrismaService],
  exports: [MachinesService],
})
export class MachinesModule {}
