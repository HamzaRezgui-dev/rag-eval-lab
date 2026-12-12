import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiExtraModels, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ApiErrors } from '../common/api-docs';
import { isUnknownClient, requestClientKey } from '../common/client-ip.guard';
import { hashedClient } from '../common/logging';
import { requestIdOf } from '../common/request-id';
import { APP_CONFIG, type AppConfig, runtimeConfig } from '../config';
import { AskAdmission } from './ask.admission';
import { AskDto } from './ask.dto';
import { type AnswerResult, AnswerService, type AnswerSink } from './answer.service';
import { ASK_EVENT_MODELS, ASK_SSE_DESCRIPTION } from './ask.openapi';
import { RequestTimingRepository } from './request-timing.repository';
import { SseWriter } from './sse';

const limits = runtimeConfig;

/** Asks per minute for one throttler bucket. Clients without a usable X-Client-IP share
 * one bucket (DOS-1), which must never be looser than a known client's own limit: the
 * stricter of the two (review N3; with the defaults 4, not 10). */
export function askLimitPerMin(
  unknownClient: boolean,
  l: Pick<AppConfig, 'unknownClientLimitPerMin'> & { ask: Pick<AppConfig['ask'], 'limitPerMin'> },
): number {
  return unknownClient
    ? Math.min(l.unknownClientLimitPerMin, l.ask.limitPerMin)
    : l.ask.limitPerMin;
}

/** Logs one privacy-safe line per ask (PRIV-4): ids, hashed client, config, k, status,
 * timings, counts. Never question text, answer text, raw output or chunk ids. */
export function askLogLine(
  requestId: string,
  clientKey: string | null,
  route: 'ask' | 'internal',
  dto: { config: string; k?: number; questionId?: string },
  k: number,
  result: AnswerResult | null,
  status: string,
) {
  return {
    event: 'ask',
    route,
    reqId: requestId,
    client: clientKey === null ? null : hashedClient(clientKey),
    config: dto.config,
    k,
    kind: dto.questionId === undefined ? 'free_text' : 'dataset',
    status,
    reachedSlot: result?.log.reachedSlot ?? false,
    timings: result?.log.timings ?? null,
    nPassages: result?.log.nPassages ?? 0,
    nCitations: result?.log.nCitations ?? 0,
    answerChars: result?.log.answerChars ?? 0,
    ...(result?.log.outputChars !== undefined ? { outputChars: result.log.outputChars } : {}),
    ...(result?.log.invalidReason ? { invalidReason: result.log.invalidReason } : {}),
    ...(result?.log.llmFailure ? { llmFailure: result.log.llmFailure } : {}),
  };
}

@ApiTags('ask')
@ApiExtraModels(...ASK_EVENT_MODELS)
@Controller('api')
export class AskController {
  private readonly logger = new Logger('Ask');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly admission: AskAdmission,
    private readonly answers: AnswerService,
    private readonly timingsRepo: RequestTimingRepository,
  ) {}

  @Post('ask')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Answer a question from retrieved passages, streamed as server-sent events.',
    description: ASK_SSE_DESCRIPTION,
  })
  @ApiResponse({
    status: 200,
    description: 'Server-sent events; payload schemas Ask*Event (see the description).',
    content: { 'text/event-stream': { schema: { type: 'string' } } },
  })
  @ApiErrors(400, 404, 413, 415, 422, 429, 503)
  @Throttle({
    default: {
      ttl: 60_000,
      limit: (ctx) => askLimitPerMin(isUnknownClient(ctx), limits),
    },
  })
  async ask(@Body() dto: AskDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    const requestId = requestIdOf(req);
    const clientKey = requestClientKey(req);
    // The ask's one AbortSignal: client gone, or the 120 s hard deadline (DOS-14). The
    // close listener goes on BEFORE admission (questionId lookup, llm /tokenize): a
    // client that leaves in that window must not get a generation, spend a cap unit or
    // keep its in-flight token (review S1).
    const ctrl = clientAbort(res);
    let admitted: Awaited<ReturnType<AskAdmission['admit']>>;
    try {
      admitted = await this.admission.admit(dto, clientKey);
    } catch (err) {
      this.logger.log(askLogLine(requestId, clientKey, 'ask', dto, dto.k ?? 3, null, codeOf(err)));
      throw err; // plain JSON through the exception filter, before any stream
    }
    const { release, ...input } = admitted;
    if (ctrl.signal.aborted) {
      input.ticket?.release();
      release();
      this.logger.log(askLogLine(requestId, clientKey, 'ask', dto, input.k, null, 'aborted'));
      this.timingsRepo.record(input.config, input.k, emptyTimingsRow(), 'aborted');
      return;
    }

    const deadline = setTimeout(() => ctrl.abort('deadline'), this.config.ask.askDeadlineMs);
    const sse = new SseWriter(res);
    const heartbeat = setInterval(() => sse.heartbeat(), this.config.ask.heartbeatMs);
    let result: AnswerResult | null = null;
    let status = 'error';
    try {
      sse.open(requestId);
      sse.event('accepted', { requestId, config: input.config, k: input.k });
      const sink: AnswerSink = {
        retrieval: (e) => sse.event('retrieval', e),
        queued: (position, etaS) => sse.event('queued', { position, etaS }),
        generating: (e) => sse.event('generating', e),
        token: (delta) => sse.event('token', { delta }),
      };
      result = await this.answers.run({ ...input, requestId }, sink, ctrl.signal);
      status = result.log.status;
      if (result.kind === 'done') sse.event('done', result.done);
      else if (result.kind === 'error') sse.event('error', result.error);
    } catch (err) {
      input.ticket?.release();
      this.logger.error({ event: 'ask_failed', reqId: requestId, type: (err as Error)?.name });
      sse.event('error', {
        code: 'generator_unavailable',
        message: 'The generator is unavailable, retry shortly.',
        retryAfterS: 5,
      });
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      sse.end();
      // A client that does not read cannot keep the socket after the end (DOS-14).
      setTimeout(() => {
        if (!res.writableFinished) res.destroy();
      }, 5_000).unref();
      release(); // per-client token: after llm's stream has ended (run() drained it)
      this.logger.log(askLogLine(requestId, clientKey, 'ask', dto, input.k, result, status));
      this.timingsRepo.record(
        input.config,
        input.k,
        result?.log.timings ?? emptyTimingsRow(),
        status,
      );
    }
  }
}

/** An AbortController that aborts with reason 'client' when the response's socket closes
 * before the response was ended. Attach it before any await on the request's path. */
export function clientAbort(res: Response): AbortController {
  const ctrl = new AbortController();
  if (res.destroyed) ctrl.abort('client');
  res.on('close', () => {
    if (!res.writableEnded) ctrl.abort('client');
  });
  return ctrl;
}

function emptyTimingsRow() {
  return {
    retrievalMs: null,
    queueMs: null,
    ttftMs: null,
    promptTokens: null,
    promptMs: null,
    promptTokS: null,
    genTokens: null,
    genMs: null,
    genTokS: null,
  };
}

export function codeOf(err: unknown): string {
  const r = (err as { getResponse?: () => unknown })?.getResponse?.();
  if (r && typeof r === 'object' && typeof (r as { code?: unknown }).code === 'string') {
    return (r as { code: string }).code;
  }
  const s = (err as { getStatus?: () => number })?.getStatus?.();
  return s === 429 ? 'rate_limited' : s === 400 ? 'invalid_request' : 'error';
}
