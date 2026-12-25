import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { applyPendingRestore, databasePath } from './modules/backups/backup-files';
import { raw } from 'express';
import { lanOnlyAgents } from './common/middleware/lan-only-agents';

async function bootstrap() {
  // A restore chosen in Settings swaps the file before anything opens it
  // (the desktop app does this itself before migrating, so this is for other setups)
  applyPendingRestore(databasePath(), undefined, (msg) => new Logger('Backups').warn(msg));

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  const configService = app.get(ConfigService);
  const logger = new Logger('Bootstrap');

  // Gaming PCs reach the agent routes over the café network; nothing else
  app.use(lanOnlyAgents);
  // PC agents send screen frames as plain JPEG bytes
  app.use('/api/v1/agent/frame', raw({ type: 'image/jpeg', limit: '4mb' }));

  // CORS Configuration
  app.enableCors({
    origin: true, // In production, specify exact origins
    credentials: true,
  });

  // Global Validation Pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // API Prefix
  app.setGlobalPrefix('api/v1');

  // Swagger Documentation
  const config = new DocumentBuilder()
    .setTitle('SGH Gaming Hub CRM API')
    .setDescription(
      'Backend API for Shaukeens Gaming Hub - Customer Relationship Management System',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addTag('Authentication', 'User authentication and authorization')
    .addTag('Customers', 'Customer management endpoints')
    .addTag('Machines', 'Gaming machine management')
    .addTag(
      'Entries / Daily Sheet',
      'Session entries and daily sheet management',
    )
    .addTag('Analytics', 'Analytics and reporting endpoints')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  });

  const port = configService.get<number>('PORT') || 3000;
  // Electron sets HOST=0.0.0.0 for PC agents; lanOnlyAgents keeps the rest local
  const host = configService.get<string>('HOST');
  await (host ? app.listen(port, host) : app.listen(port));

  logger.log(`🚀 Application is running on: http://localhost:${port}`);
  logger.log(`📚 API Documentation: http://localhost:${port}/api/docs`);
  logger.log(`🔐 Default Admin: ${configService.get('SUPER_ADMIN_USERNAME')}`);
}

void bootstrap();
