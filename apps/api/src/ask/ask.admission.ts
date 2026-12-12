import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { normalizeQuestion } from '../common/text';
import { APP_CONFIG, type AppConfig, OFFLINE_ONLY_CONFIGS } from '../config';
import { QuestionsRepository } from '../questions/questions.repository';
import type { AnswerInput } from './answer.service';
import { AnswerService } from './answer.service';
import type { AskDto } from './ask.dto';
import { DEFAULT_K_GEN } from './ask.dto';
import { AskState } from './ask.state';
import { LlmError } from './llm.client';
import { LIMITS } from './prompt';
import { sanitizeForPrompt } from './sanitize';
import { StoredAnswers } from './stored-answers';

export type Admitted = Omit<AnswerInput, 'requestId'> & { release: () => void };

/**
 * Everything decided BEFORE the stream opens (ADR-021; system-design 4.2): each refusal
 * is a plain JSON 4xx/5xx with Retry-After where waiting helps, and costs no model work.
 *
 *   422 config_*            config not live
 *   503 ask_disabled        Ask is not enabled on this deployment (no llm key); no
 *                           Retry-After: waiting does not help (review N2)
 *   503 generator_unavailable  the breaker is open, or llm failed /tokenize
 *   429 ask_in_progress     this client already has an ask in flight
 *   429 daily_limit / 503 daily_budget_reached   (DOS-13); with the budget used up, a
 *                           dataset question with a stored answer is admitted instead
 *                           (stored-only: retrieval, then the stored answer, ADR-048)
 *   404/422                 unknown questionId / text differs from the dataset (PI-8)
 *   422 question_too_long   > 96 generator tokens after sanitizing (DOS-15)
 *   503 busy                lane G full or estimated wait > 45 s
 */
@Injectable()
export class AskAdmission {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly state: AskState,
    private readonly answers: AnswerService,
    private readonly questions: QuestionsRepository,
    private readonly stored: StoredAnswers,
  ) {}

  /** clientKey null = /internal/answer: no per-client in-flight rule, no daily caps. */
  async admit(dto: AskDto, clientKey: string | null): Promise<Admitted> {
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
    if (!this.config.ask.enabled) {
      throw new ApiError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'ask_disabled',
        'Answer generation is not enabled on this deployment.',
      );
    }
    if (clientKey !== null && !this.state.tryEnter(clientKey)) {
      throw new ApiError(
        HttpStatus.TOO_MANY_REQUESTS,
        'ask_in_progress',
        'An ask from this client is already in progress.',
        5,
      );
    }
    const leave = () => {
      if (clientKey !== null) this.state.leave(clientKey);
    };
    try {
      const k = dto.k ?? DEFAULT_K_GEN;
      // DOS-13 (4): with the global budget used up, a dataset question that has a stored
      // answer for this config and k is still admitted, to retrieve and show it. It
      // never generates: no breaker check, no token count, no lane G ticket.
      let storedOnly = false;
      if (clientKey !== null) {
        const cap = this.state.caps.check(clientKey);
        if (
          !cap.ok &&
          cap.code === 'daily_budget_reached' &&
          this.stored.has(dto.questionId, dto.config, k)
        ) {
          storedOnly = true;
        } else if (!cap.ok) {
          throw new ApiError(
            cap.status,
            cap.code,
            cap.code === 'daily_limit'
              ? 'Daily ask limit reached for this client.'
              : 'The demo has used its generation budget for today.',
            cap.retryAfterS,
          );
        }
      }
      if (!storedOnly && this.state.breaker.state() === 'open') {
        this.unavailable(this.state.breaker.remainingS());
      }

      let question = dto.question;
      let goldAnswer: string | undefined;
      if (dto.questionId !== undefined) {
        // PI-8: the prompt uses the dataset text; a different client text is refused.
        const row = await this.questions.byId(dto.questionId);
        if (!row) throw new ApiError(HttpStatus.NOT_FOUND, 'not_found', 'Not found.');
        question = normalizeQuestion(row.text);
        if (question !== dto.question) {
          throw new ApiError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'question_mismatch',
            'The question text does not match the dataset question.',
          );
        }
        goldAnswer = row.answer;
      }

      const sanitized = sanitizeForPrompt(question);
      if (sanitized.length === 0) {
        throw new ApiError(HttpStatus.BAD_REQUEST, 'invalid_request', 'Request validation failed.');
      }
      const base = {
        question,
        questionId: dto.questionId,
        goldAnswer,
        config: dto.config,
        k,
        capKey: clientKey,
        release: leave,
      };
      if (storedOnly) return { ...base, ticket: null, storedOnly: true };

      let tokens: number;
      try {
        // Bounded by the llm call timeout (2 s); a timeout counts as an llm failure.
        tokens = await this.answers.questionTokens(sanitized);
      } catch (err) {
        if (err instanceof LlmError) this.unavailable(this.state.breaker.remainingS() || 5);
        throw err;
      }
      if (tokens > LIMITS.questionMaxTokens) {
        throw new ApiError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'question_too_long',
          'The question is too long.',
        );
      }

      const adm = this.state.lane.admit();
      if (!adm.ok) {
        throw new ApiError(
          HttpStatus.SERVICE_UNAVAILABLE,
          'busy',
          'The generator is busy, retry shortly.',
          adm.retryAfterS,
        );
      }
      return { ...base, ticket: adm.ticket };
    } catch (err) {
      leave();
      throw err;
    }
  }

  private unavailable(retryAfterS: number): never {
    throw new ApiError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'generator_unavailable',
      'The generator is unavailable, retry shortly.',
      retryAfterS,
    );
  }
}
