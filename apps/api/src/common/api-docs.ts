import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiResponse } from '@nestjs/swagger';

/** The one error body every non-2xx response has (EXP-8): fixed texts, never input. */
export class ErrorBody {
  @ApiProperty({ example: 'invalid_request' })
  code: string;

  @ApiProperty({ example: 'Request validation failed.' })
  message: string;
}

const RETRY_AFTER = {
  'Retry-After': { description: 'Seconds to wait before retrying.', schema: { type: 'integer' } },
};

const DESCRIPTIONS: Record<number, string> = {
  400: 'invalid_request: validation failed (unknown fields, bad enum, out-of-range number, malformed id).',
  404: 'not_found',
  413: 'payload_too_large: body over 16 KB.',
  415: 'unsupported_media_type: body is not application/json.',
  422: 'No Retry-After: config_unavailable (search/ask: config not served; questions: several ready corpora and SERVE_SUBSET unset), config_offline_only, query_too_long (search only), question_too_long and question_mismatch (ask only).',
  429: 'Retry-After set: rate_limited (per client); ask only: ask_in_progress (one ask in flight per client), daily_limit (per-client generations per UTC day).',
  503: 'Transient, Retry-After set: busy, retrieval_unavailable, corpus_unavailable (no ready corpus yet), db_timeout, db_unavailable; ask only: generator_unavailable, daily_budget_reached; ask_disabled (Ask is not enabled on this deployment, no Retry-After).',
};

/** Documents error responses with the shared {code, message} body. */
export function ApiErrors(...statuses: number[]) {
  return applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({
        status,
        description: DESCRIPTIONS[status] ?? 'error',
        type: ErrorBody,
        headers: status === 429 || status === 503 ? RETRY_AFTER : undefined,
      }),
    ),
  );
}

/** For jsonb columns returned as stored (keys are the stored snake_case keys). */
export const JSON_OBJECT = { type: 'object', additionalProperties: true } as const;
