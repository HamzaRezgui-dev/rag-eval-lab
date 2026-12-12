import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ALL_CONFIGS, type RetrievalConfig } from '../config';
import { LicenseDto } from '../common/license';
import { SearchResult, SearchTimings } from '../search/search.dto';
import { ASK_ERROR_CODES, type AskErrorCode, type AskOutcome, type AskTimings } from './ask.types';

/**
 * OpenAPI models of the /api/ask SSE payloads (components/schemas, via ApiExtraModels).
 * OpenAPI cannot describe an event stream, so the operation's description names the
 * events and these schemas give each `data:` payload. The web contract test can validate
 * its fixtures against them.
 */
export const ASK_SSE_DESCRIPTION = [
  'Refusals come BEFORE the stream as plain JSON {code, message}: 400 invalid_request,',
  '404 not_found (unknown questionId), 422 config_unavailable | config_offline_only |',
  'question_too_long (> 96 generator tokens) | question_mismatch (questionId with a',
  'different text), 429 rate_limited | ask_in_progress | daily_limit (Retry-After),',
  '503 busy | generator_unavailable | daily_budget_reached (Retry-After), 503',
  'ask_disabled (Ask is not enabled on this deployment; no Retry-After).',
  '',
  'Admitted: 200 text/event-stream. Each event is `event: <name>` + one `data:` line',
  'of JSON; `: hb` comment lines every 10 s are heartbeats. Order:',
  'accepted (AskAcceptedEvent) -> retrieval (AskRetrievalEvent) -> queued*',
  '(AskQueuedEvent, while waiting for the single generation slot) -> generating',
  '(AskGeneratingEvent) -> token* (AskTokenEvent) -> done (AskDoneEvent) | error',
  '(AskErrorEvent). done/error is always last; the server then closes the stream.',
  'An ask without generation (outcome stored, low_relevance or no_passages) goes from',
  'retrieval straight to done. Once the daily generation budget is used up, a dataset',
  'question of the stored eval run asked with its config and k gets outcome stored',
  'instead of 503 daily_budget_reached. Render answer and deltas as plain text only.',
].join('\n');

export class AskAcceptedEvent {
  @ApiProperty()
  requestId: string;

  @ApiProperty({ enum: ALL_CONFIGS })
  config: RetrievalConfig;

  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 })
  k: number;
}

export class AskRetrievalEvent {
  @ApiProperty({ type: [SearchResult] })
  results: SearchResult[];

  @ApiProperty({ type: SearchTimings, description: 'Milliseconds, measured in ml-serve.' })
  timingsMs: SearchTimings;

  @ApiProperty({ type: LicenseDto })
  license: LicenseDto;
}

export class AskQueuedEvent {
  @ApiProperty({ type: 'integer', minimum: 1, description: '1 = next in line.' })
  position: number;

  @ApiProperty({ type: 'integer', minimum: 0, description: 'Estimated seconds to the slot.' })
  etaS: number;
}

export class AskGeneratingEvent {
  @ApiProperty({
    type: [Number],
    description:
      'Chunk ids in the prompt, in prompt order. A retrieved passage missing here did not ' +
      'fit the 768-token passage budget.',
  })
  passagesInPrompt: number[];

  @ApiProperty({ type: [Number], description: 'Chunk ids cut at a sentence boundary.' })
  truncated: number[];
}

export class AskTokenEvent {
  @ApiProperty({ description: 'Next piece of the answer, plain text.' })
  delta: string;
}

export class AskTimingsDto implements AskTimings {
  @ApiProperty({ type: 'number', nullable: true, description: 'ml-serve total.' })
  retrievalMs: number | null;

  @ApiProperty({ type: 'number', nullable: true, description: 'Wait for the generation slot.' })
  queueMs: number | null;

  @ApiProperty({
    type: 'number',
    nullable: true,
    description: 'api wall clock: request sent to llama-server -> first generated token.',
  })
  ttftMs: number | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'llama.cpp timings.prompt_n (tokens processed, prefix reuse excluded).',
  })
  promptTokens: number | null;

  @ApiProperty({ type: 'number', nullable: true, description: 'llama.cpp timings.prompt_ms.' })
  promptMs: number | null;

  @ApiProperty({
    type: 'number',
    nullable: true,
    description: 'llama.cpp timings.prompt_per_second.',
  })
  promptTokS: number | null;

  @ApiProperty({ type: 'integer', nullable: true, description: 'llama.cpp timings.predicted_n.' })
  genTokens: number | null;

  @ApiProperty({ type: 'number', nullable: true, description: 'llama.cpp timings.predicted_ms.' })
  genMs: number | null;

  @ApiProperty({
    type: 'number',
    nullable: true,
    description: 'llama.cpp timings.predicted_per_second.',
  })
  genTokS: number | null;
}

export class AskGold {
  @ApiProperty()
  answer: string;
}

export class AskStoredInfo {
  @ApiProperty({ description: 'eval_run id of the stored generation run.' })
  runId: string;

  @ApiProperty({ example: 'gen-dense-k3' })
  configName: string;

  @ApiProperty({ example: 'dev2000/gen200' })
  subset: string;

  @ApiProperty({ description: 'Generator model (Hugging Face repo / GGUF file).' })
  generator: string;

  @ApiProperty({ description: 'llama.cpp build that generated the stored answer.' })
  llamaBuild: string;
}

export class AskDoneEvent {
  @ApiProperty({
    enum: ['answered', 'stored', 'low_relevance', 'no_passages'],
    description:
      'answered: the model ran. stored: the daily generation budget is used up; this ' +
      'dataset question shows the answer the same model gave it in a stored eval run ' +
      '(see `stored`), from the same passages, which retrieval returned again now; ' +
      'nothing was generated. low_relevance: free text under the relevance gate, no ' +
      'generation ("no confident answer"). no_passages: nothing to answer from.',
  })
  outcome: AskOutcome;

  @ApiProperty({
    description:
      'Plain text. "not in the passages" with citations [] means the model found no ' +
      'support. Empty unless outcome is answered or stored.',
  })
  answer: string;

  @ApiProperty({
    type: [Number],
    description: 'Chunk ids from the retrieval event, at most 4, only passages in the prompt.',
  })
  citations: number[];

  @ApiProperty({ type: [Number] })
  passagesInPrompt: number[];

  @ApiPropertyOptional({ type: AskGold, description: 'Dataset questions only.' })
  gold?: AskGold;

  @ApiProperty({ type: AskTimingsDto })
  timings: AskTimingsDto;

  @ApiProperty({ description: 'Hash of the prompt template and decoding settings.' })
  promptVersion: string;

  @ApiPropertyOptional({ type: AskStoredInfo, description: 'outcome stored only.' })
  stored?: AskStoredInfo;
}

export class AskErrorEvent {
  @ApiProperty({ enum: ASK_ERROR_CODES })
  code: AskErrorCode;

  @ApiProperty({ description: "Fixed text per code; show the UI's own text instead." })
  message: string;

  @ApiPropertyOptional({ type: 'integer' })
  retryAfterS?: number;
}

export const ASK_EVENT_MODELS = [
  AskAcceptedEvent,
  AskRetrievalEvent,
  AskQueuedEvent,
  AskGeneratingEvent,
  AskTokenEvent,
  AskDoneEvent,
  AskErrorEvent,
];
