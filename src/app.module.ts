import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { UserAdministrationModule } from './auth/users/user-administration.module';
import {
  buildTypeOrmOptions,
  DATABASE_SYNCHRONIZE_ENV,
} from './config/database.config';
import { DevicesModule } from './devices/devices.module';
import { HealthModule } from './health/health.module';
import { RemoteSessionsModule } from './remote-sessions/remote-sessions.module';
import { SignalingModule } from './signaling/signaling.module';
import { SupportRequestsModule } from './support-requests/support-requests.module';

@Module({
  imports: [
    ConfigModule.forRoot(),

    // `forRootAsync` y no un objeto literal: asi las opciones se construyen
    // cuando `ConfigModule` ya cargo el `.env`, y no dependen del orden en
    // que se evalue este array.
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) =>
        buildTypeOrmOptions({
          DATABASE_URL: configService.get<string>('DATABASE_URL'),
          NODE_ENV: configService.get<string>('NODE_ENV'),
          [DATABASE_SYNCHRONIZE_ENV]: configService.get<string>(
            DATABASE_SYNCHRONIZE_ENV,
          ),
        }),
    }),
    AuthModule,
    // `PATCH /auth/users/:id`: desactivacion/reactivacion con revocacion.
    UserAdministrationModule,
    DevicesModule,
    SupportRequestsModule,
    RemoteSessionsModule,
    SignalingModule,
    // `GET /health` y `GET /health/ready`, sin autenticacion.
    HealthModule,
  ],
  controllers: [],
  providers: [],
})
export class AppModule {}
