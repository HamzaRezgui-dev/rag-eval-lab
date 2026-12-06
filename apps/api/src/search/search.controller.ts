import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ApiErrors } from '../common/api-docs';
import { isUnknownClient } from '../common/client-ip.guard';
import { ApiError } from '../common/errors';
import { requestIdOf } from '../common/request-id';
import { APP_CONFIG, OFFLINE_ONLY_CONFIGS, runtimeConfig, type AppConfig } from '../config';
import { MlClient } from './ml.client';
import { SearchDto, SearchResponse } from './search.dto';

const limits = runtimeConfig;

@ApiTags('search')
@Controller('api')
export class SearchController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ml: MlClient,
  ) {}

  @Post('search')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ranked paragraphs for a question with one live retrieval config.' })
  @ApiOkResponse({ type: SearchResponse })
  @ApiErrors(400, 413, 415, 422, 429, 503)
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
        'This retrieval config is not served by this deployment.',
      );
    }
    return this.ml.retrieve(
      { query: dto.question, config: dto.config, k: dto.k ?? 10, questionId: dto.questionId },
      requestIdOf(req),
    );
  }
}
