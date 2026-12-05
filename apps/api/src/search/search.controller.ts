import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { isUnknownClient } from '../common/client-ip.guard';
import { ApiError } from '../common/errors';
import { requestIdOf } from '../common/request-id';
import { APP_CONFIG, OFFLINE_ONLY_CONFIGS, runtimeConfig, type AppConfig } from '../config';
import { MlClient, type SearchResponse } from './ml.client';
import { SearchDto } from './search.dto';

const limits = runtimeConfig;

@Controller('api')
export class SearchController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ml: MlClient,
  ) {}

  @Post('search')
  @HttpCode(HttpStatus.OK)
  @Throttle({
    default: {
      ttl: 60_000,
      limit: (ctx) =>
        isUnknownClient(ctx) ? limits.unknownClientLimitPerMin : limits.searchLimitPerMin,
    },
  })
  async search(@Body() dto: SearchDto, @Req() req: Request): Promise<SearchResponse> {
    if (OFFLINE_ONLY_CONFIGS.includes(dto.config)) {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'config_offline_only',
        'This config is evaluated offline only (too expensive for this CPU).',
      );
    }
    if (!this.config.liveConfigs.includes(dto.config)) {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'config_unavailable',
        'This config is not available yet.',
      );
    }
    return this.ml.retrieve(
      { query: dto.question, config: dto.config, k: dto.k ?? 10, questionId: dto.questionId },
      requestIdOf(req),
    );
  }
}
