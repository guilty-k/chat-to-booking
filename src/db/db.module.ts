import { Global, Module } from '@nestjs/common';
import { DbService } from './db.service';
import { PgBus } from './pg-bus';

@Global()
@Module({ providers: [DbService, PgBus], exports: [DbService, PgBus] })
export class DbModule {}
