import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { ClientIpThrottlerGuard, isUnknownClient } from './common/client-ip.guard';
import { loggerParams } from './common/logging';
import { StrictValidationPipe } from './common/strict-validation.pipe';
import { APP_CONFIG, runtimeConfig as config } from './config';
import { DbModule } from './db/db.module';
import { ServedCorpus } from './db/served-corpus';
import { HealthController } from './health/health.controller';
import { QuestionsController } from './questions/questions.controller';
import { QuestionsRepository } from './questions/questions.repository';
import { RunsController } from './runs/runs.controller';
import { RunsRepository } from './runs/runs.repository';
import { FETCH, MlClient } from './search/ml.client';
import { SearchController } from './search/search.controller';
import { AnswerService } from './ask/answer.service';
import { AskAdmission } from './ask/ask.admission';
import { AskController } from './ask/ask.controller';
import { AskState } from './ask/ask.state';
import { CLOCK, systemClock } from './ask/clock';
import { InternalController, InternalGuard } from './ask/internal.controller';
import { LLM_FETCH, LlmClient } from './ask/llm.client';
import { RequestTimingRepository } from './ask/request-timing.repository';
import { StoredAnswers } from './ask/stored-answers';

@Module({
  imports: [
    LoggerModule.forRoot(loggerParams),
    // In-memory storage with TTL eviction (ADR-018, DOS-9); single api instance.
    ThrottlerModule.forRoot({
      throttlers: [
        {
          name: 'default',
          ttl: 60_000,
          limit: (ctx) =>
            isUnknownClient(ctx) ? config.unknownClientLimitPerMin : config.readLimitPerMin,
        },
      ],
    }),
    DbModule,
  ],
  controllers: [
    HealthController,
    SearchController,
    QuestionsController,
    RunsController,
    AskController,
    InternalController,
  ],
  providers: [
    { provide: APP_CONFIG, useValue: config },
    { provide: FETCH, useValue: globalThis.fetch.bind(globalThis) },
    MlClient,
    { provide: LLM_FETCH, useValue: globalThis.fetch.bind(globalThis) },
    { provide: CLOCK, useValue: systemClock },
    LlmClient,
    AskState,
    // Committed stored answers (DOS-13 (4), ADR-048); read once at startup.
    { provide: StoredAnswers, useFactory: () => StoredAnswers.fromFile() },
    AnswerService,
    AskAdmission,
    InternalGuard,
    RequestTimingRepository,
    ServedCorpus,
    QuestionsRepository,
    RunsRepository,
    { provide: APP_GUARD, useClass: ClientIpThrottlerGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    {
      provide: APP_PIPE,
      useValue: new StrictValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        // Never include the rejected value in errors (the filter hides messages anyway).
        validationError: { target: false, value: false },
      }),
    },
  ],
})
export class AppModule {}
