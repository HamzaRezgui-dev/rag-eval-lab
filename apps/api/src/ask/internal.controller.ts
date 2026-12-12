import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { requestIdOf } from '../common/request-id';
import { APP_CONFIG, type AppConfig } from '../config';
import { AskAdmission } from './ask.admission';
import { askLogLine, clientAbort, codeOf } from './ask.controller';
import { AskDto } from './ask.dto';
import type { RetrievalEvent } from './ask.types';
import { type AnswerResult, AnswerService } from './answer.service';
import { PROMPT_VERSION, GENERATION, LIMITS } from './prompt';

const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * /internal/answer exists only with INTERNAL_ROUTES_ENABLED=true (404 otherwise, as if
 * absent) and needs `Authorization: Bearer ${INTERNAL_TOKEN}`, compared in constant time
 * over sha256 digests (EXP-7). web never proxies /internal/*.
 */
@Injectable()
export class InternalGuard implements CanActivate {
  private readonly expected: Buffer | null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.expected = config.ask.internalEnabled ? digest(config.ask.internalToken) : null;
  }

  canActivate(context: ExecutionContext): boolean {
    if (this.expected === null) throw new NotFoundException();
    const header = context.switchToHttp().getRequest<Request>().headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!timingSafeEqual(digest(token), this.expected)) throw new UnauthorizedException();
    return true;
  }
}

/**
 * Non-streaming answer for the offline generation eval (plan section 5, EXP-11): the
 * same AskAdmission and AnswerService as /api/ask (same prompt builder, budget, schema,
 * lane G, llm client and breaker). Differences, all deliberate: no per-IP throttle or
 * in-flight rule, no daily caps (ADR-041: the route is absent in production), and the
 * events are collected instead of streamed. The result carries what a stored generation
 * run needs to be reproducible: prompt version, llama.cpp build, decoding settings.
 */
@ApiExcludeController()
@SkipThrottle()
@UseGuards(InternalGuard)
@Controller('internal')
export class InternalController {
  private readonly logger = new Logger('Ask');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly admission: AskAdmission,
    private readonly answers: AnswerService,
  ) {}

  @Post('answer')
  @HttpCode(HttpStatus.OK)
  async answer(@Body() dto: AskDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    const requestId = requestIdOf(req);
    // Before admission, as on /api/ask (review S1): a caller gone during admission
    // gets no retrieval, no lane G place and no generation.
    const ctrl = clientAbort(res);
    let admitted: Awaited<ReturnType<AskAdmission['admit']>>;
    try {
      admitted = await this.admission.admit(dto, null);
    } catch (err) {
      this.logger.log(askLogLine(requestId, null, 'internal', dto, dto.k ?? 3, null, codeOf(err)));
      throw err;
    }
    const { release, ...input } = admitted;
    if (ctrl.signal.aborted) {
      input.ticket?.release();
      release();
      this.logger.log(askLogLine(requestId, null, 'internal', dto, input.k, null, 'aborted'));
      return;
    }
    const deadline = setTimeout(() => ctrl.abort('deadline'), this.config.ask.askDeadlineMs);
    let retrieval: RetrievalEvent | null = null;
    let result: AnswerResult | null = null;
    try {
      result = await this.answers.run(
        { ...input, requestId },
        {
          retrieval: (e) => (retrieval = e),
          queued: () => undefined,
          generating: () => undefined,
          token: () => undefined,
        },
        ctrl.signal,
      );
    } finally {
      clearTimeout(deadline);
      input.ticket?.release();
      release();
    }
    this.logger.log(
      askLogLine(requestId, null, 'internal', dto, input.k, result, result.log.status),
    );
    if (result.kind === 'aborted') return;
    const ranked = (retrieval as RetrievalEvent | null)?.results.map((r) => ({
      chunkId: r.chunkId,
      rank: r.rank,
      score: r.score,
    }));
    res.status(200).json({
      requestId,
      result: result.kind,
      ...(result.kind === 'done' ? { ...result.done, llamaBuild: result.build } : {}),
      ...(result.kind === 'error' ? { error: result.error } : {}),
      retrieved: ranked ?? [],
      generation: {
        promptVersion: PROMPT_VERSION,
        kGen: input.k,
        config: input.config,
        maxTokens: GENERATION.maxTokens,
        temperature: GENERATION.temperature,
        seed: GENERATION.seed,
        passageBudget: LIMITS.passageBudget,
        passageCap: LIMITS.passageCap,
        ctx: LIMITS.ctx,
      },
    });
  }
}
