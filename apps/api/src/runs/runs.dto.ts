import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { JSON_OBJECT } from '../common/api-docs';
import { LicenseDto } from '../common/license';
import { QUESTION_TYPES, SUBSETS } from '../questions/questions.dto';

// Bounds (threat model DOS-7): pages of at most 50 rows, bounded offsets, exactly two
// UUIDs for compare, enums for every filter. The SQL takes them as $n parameters only.
export const RUN_KINDS = ['retrieval', 'generation'] as const;
export const MISSED = ['one', 'both'] as const;
export const MAX_PAGE_SIZE = 50;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE = 500;
export const DEFAULT_CUTOFF_K = 10;

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
export const UUID_PATTERN = new RegExp(`^${UUID}$`);
export const UUID_PAIR_PATTERN = new RegExp(`^${UUID},${UUID}$`);

const lower = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.toLowerCase() : value;

class PageQuery {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: MAX_PAGE, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: MAX_PAGE_SIZE,
    default: DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  pageSize?: number;
}

export class ListRunsQuery extends PageQuery {
  @ApiPropertyOptional({ enum: RUN_KINDS })
  @IsOptional()
  @IsIn(RUN_KINDS)
  kind?: (typeof RUN_KINDS)[number];

  @ApiPropertyOptional({ enum: SUBSETS })
  @IsOptional()
  @IsIn(SUBSETS)
  subset?: (typeof SUBSETS)[number];
}

export class LatestRunsQuery {
  @ApiPropertyOptional({ enum: SUBSETS })
  @IsOptional()
  @IsIn(SUBSETS)
  subset?: (typeof SUBSETS)[number];
}

export class CompareRunsQuery {
  @ApiProperty({
    description: 'Exactly two run ids, comma-separated: `a,b`. Deltas are b - a.',
    pattern: UUID_PAIR_PATTERN.source,
    example: '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d,9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  })
  @Transform(lower)
  @IsString()
  @Matches(UUID_PAIR_PATTERN)
  ids: string;
}

export class RunIdParam {
  @ApiProperty({ format: 'uuid' })
  @Transform(lower)
  @IsString()
  @Matches(UUID_PATTERN)
  id: string;
}

export class RunResultsQuery extends PageQuery {
  @ApiPropertyOptional({ enum: QUESTION_TYPES })
  @IsOptional()
  @IsIn(QUESTION_TYPES)
  type?: (typeof QUESTION_TYPES)[number];

  @ApiPropertyOptional({
    enum: MISSED,
    description:
      'both: no gold paragraph in the top k; one: some but not all gold paragraphs in the top k.',
  })
  @IsOptional()
  @IsIn(MISSED)
  missed?: (typeof MISSED)[number];

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: 20,
    default: DEFAULT_CUTOFF_K,
    description: 'Cutoff that defines "missed" and nFound.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  k?: number;
}

// ---- responses ------------------------------------------------------------------------

const METRIC_GROUP = {
  type: 'object',
  properties: { n: { type: 'integer', description: 'Questions in this group.' } },
  additionalProperties: { type: 'number' },
} as const;

const METRICS_SCHEMA = {
  type: 'object',
  description:
    'eval_run.metrics as stored by the eval CLI. Groups overall | bridge | comparison map ' +
    'metric names (recall@k, hit@k, both_hit@k for k >= 2, mrr, ndcg@10; k in 1, 2, 5, 10, 20) ' +
    'to numbers. Other keys: latency_ms {p50, p95, mean, host_label}, depth, ranx_check, ' +
    'n_questions_without_gold.',
  properties: {
    overall: METRIC_GROUP,
    bridge: METRIC_GROUP,
    comparison: METRIC_GROUP,
  },
  additionalProperties: true,
} as const;

export class RunSummary {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: RUN_KINDS })
  kind: string;

  @ApiProperty({ example: 'dense-bge-hnsw' })
  configName: string;

  @ApiProperty({
    ...JSON_OBJECT,
    description:
      'The config exactly as hashed (snake_case keys): name, retriever, embedder, ' +
      'search_mode, ef_search, depth, ks, store_top, max_lexemes, rrf_k, candidates, ' +
      'rerank {model, top_n}, description.',
  })
  config: Record<string, unknown>;

  @ApiProperty()
  configHash: string;

  @ApiProperty({ enum: ['fts', 'exact', 'hnsw'] })
  searchMode: string;

  @ApiProperty({ example: 'dev2000' })
  subset: string;

  @ApiProperty({ type: 'integer', description: 'Paragraphs in the corpus the run searched.' })
  corpusSize: number;

  @ApiProperty({ type: 'integer' })
  nQuestions: number;

  @ApiProperty({ description: 'false: evaluated offline only, not servable live (ADR-027).' })
  liveAvailable: boolean;

  @ApiProperty(METRICS_SCHEMA)
  metrics: Record<string, unknown>;

  @ApiProperty({ description: 'git describe of the code that made the run.' })
  codeVersion: string;

  @ApiProperty({ ...JSON_OBJECT, description: 'Host the run was measured on (label, cpu, ...).' })
  host: Record<string, unknown>;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class RunListItem extends RunSummary {
  @ApiProperty()
  corpusHash: string;

  @ApiProperty({ type: 'integer', nullable: true })
  durationMs: number | null;
}

export class RunDetail extends RunListItem {
  @ApiProperty(JSON_OBJECT)
  modelRevisions: Record<string, unknown>;

  @ApiProperty(JSON_OBJECT)
  embeddingsHashes: Record<string, unknown>;

  @ApiProperty({ description: 'Runs with the same key must reproduce the same metrics.' })
  runKey: string;
}

export class RunPage {
  @ApiProperty({ type: [RunListItem] })
  items: RunListItem[];

  @ApiProperty({ type: 'integer' })
  page: number;

  @ApiProperty({ type: 'integer' })
  pageSize: number;

  @ApiProperty({ type: 'integer' })
  total: number;
}

export class LatestRuns {
  @ApiProperty({
    type: [RunSummary],
    description: 'Newest complete retrieval run per (subset, config, search mode, config hash).',
  })
  items: RunSummary[];
}

export class CompareRow {
  @ApiProperty({ enum: ['overall', 'bridge', 'comparison'] })
  group: string;

  @ApiProperty({ example: 'both_hit@10', description: 'Metric name, or "n".' })
  metric: string;

  @ApiProperty({ nullable: true, type: 'number' })
  a: number | null;

  @ApiProperty({ nullable: true, type: 'number' })
  b: number | null;

  @ApiProperty({ nullable: true, type: 'number', description: 'b - a' })
  delta: number | null;
}

export class RunComparison {
  @ApiProperty({ type: RunDetail })
  a: RunDetail;

  @ApiProperty({ type: RunDetail })
  b: RunDetail;

  @ApiProperty({
    description: 'Both runs searched the same corpus; if false the numbers are not comparable.',
  })
  sameCorpus: boolean;

  @ApiProperty({ type: [CompareRow], description: 'Metrics present in both runs, by group.' })
  rows: CompareRow[];
}

export class GoldHit {
  @ApiProperty({ type: 'integer' })
  chunkId: number;

  @ApiProperty({ type: 'string', nullable: true })
  title: string | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: '1-based rank within the retrieval depth (100); null if not retrieved.',
  })
  rank: number | null;
}

export class RankedHit {
  @ApiProperty({ type: 'integer' })
  rank: number;

  @ApiProperty({ type: 'integer' })
  chunkId: number;

  @ApiProperty({ type: 'number' })
  score: number;

  @ApiProperty({ type: 'string', nullable: true })
  title: string | null;

  @ApiProperty()
  isGold: boolean;
}

export class RunResultItem {
  @ApiProperty({ description: 'HotpotQA question id (24 hex chars).' })
  questionId: string;

  @ApiProperty()
  question: string;

  @ApiProperty({ enum: QUESTION_TYPES })
  type: string;

  @ApiProperty()
  answer: string;

  @ApiProperty({ type: [GoldHit], description: 'Gold paragraphs and where they landed.' })
  gold: GoldHit[];

  @ApiProperty({ type: [RankedHit], description: 'Retrieved list, stored to depth 20.' })
  ranked: RankedHit[];

  @ApiProperty({ type: 'integer', description: 'Gold paragraphs within the top k.' })
  nFound: number;

  @ApiProperty({ ...JSON_OBJECT, description: 'Per-question metrics as stored.' })
  metrics: Record<string, unknown>;

  @ApiProperty({ ...JSON_OBJECT, description: 'Per-question timings (ms) on the run host.' })
  timings: Record<string, unknown>;
}

export class MissedSummaryRow {
  @ApiProperty({ enum: QUESTION_TYPES })
  type: string;

  @ApiProperty({ type: 'integer' })
  n: number;

  @ApiProperty({ type: 'integer' })
  foundAll: number;

  @ApiProperty({ type: 'integer' })
  missedOne: number;

  @ApiProperty({ type: 'integer' })
  missedBoth: number;
}

export class RunResultsPage {
  @ApiProperty({ format: 'uuid' })
  runId: string;

  @ApiProperty({ type: 'integer' })
  k: number;

  @ApiProperty({ type: [RunResultItem] })
  items: RunResultItem[];

  @ApiProperty({ type: 'integer' })
  page: number;

  @ApiProperty({ type: 'integer' })
  pageSize: number;

  @ApiProperty({ type: 'integer', description: 'Rows matching the filters.' })
  total: number;

  @ApiProperty({
    type: [MissedSummaryRow],
    description: 'Per question type at this k, ignoring the type and missed filters.',
  })
  summary: MissedSummaryRow[];

  @ApiProperty({ type: LicenseDto })
  license: LicenseDto;
}
