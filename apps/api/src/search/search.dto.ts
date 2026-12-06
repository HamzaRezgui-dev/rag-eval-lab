import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { LicenseDto } from '../common/license';
import { normalizeQuestion } from '../common/text';
import { CodePointLength, MaxUtf8Bytes } from '../common/validators';
import { ALL_CONFIGS, type RetrievalConfig } from '../config';

export const QUESTION_ID_PATTERN = /^[0-9a-f]{24}$/;

export class SearchDto {
  @ApiProperty({
    minLength: 3,
    maxLength: 300,
    description:
      'Normalized first (NFKC, control characters removed, whitespace collapsed); then ' +
      '3..300 Unicode code points and at most 600 UTF-8 bytes.',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeQuestion(value) : value,
  )
  @IsString()
  @CodePointLength(3, 300)
  @MaxUtf8Bytes(600)
  question: string;

  @ApiProperty({
    enum: ALL_CONFIGS,
    description:
      'Live: the configs in LIVE_CONFIGS (fts, dense, hybrid). hybrid_rerank and ' +
      'dense:granite answer 422 config_offline_only; a config this deployment does not ' +
      'serve answers 422 config_unavailable.',
  })
  @IsIn(ALL_CONFIGS)
  config: RetrievalConfig;

  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 20, default: 10 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  k?: number;

  @ApiPropertyOptional({
    pattern: QUESTION_ID_PATTERN.source,
    description: 'HotpotQA question id: results then carry gold flags.',
  })
  @IsOptional()
  @Matches(QUESTION_ID_PATTERN)
  questionId?: string;
}

// ---- response ------------------------------------------------------------------------

export class GoldFlag {
  @ApiProperty()
  isGold: boolean;

  @ApiProperty({ type: [Number], description: 'Supporting sentence ids (0-based).' })
  sentIds: number[];
}

export class SearchResult {
  @ApiProperty({ type: 'integer' })
  chunkId: number;

  @ApiProperty({ type: 'integer' })
  rank: number;

  @ApiProperty({
    type: 'number',
    description:
      'fts: ts_rank_cd; dense: cosine similarity; hybrid: RRF score. Only the order is comparable across configs.',
  })
  score: number;

  @ApiProperty()
  title: string;

  @ApiProperty()
  text: string;

  @ApiProperty({ type: [String] })
  sentences: string[];

  @ApiPropertyOptional({ type: GoldFlag, description: 'Only when questionId was sent.' })
  gold?: GoldFlag;
}

/** Stage timings per config: fts {fts, total}; dense {embed, dense, total};
 * hybrid {embed, fts, dense, fuse, total}. */
export const TIMING_KEYS = ['embed', 'fts', 'dense', 'fuse', 'total'] as const;
export type TimingKey = (typeof TIMING_KEYS)[number];

export class SearchTimings {
  @ApiPropertyOptional({ type: 'number' })
  embed?: number;

  @ApiPropertyOptional({ type: 'number' })
  fts?: number;

  @ApiPropertyOptional({ type: 'number' })
  dense?: number;

  @ApiPropertyOptional({ type: 'number' })
  fuse?: number;

  @ApiProperty({ type: 'number' })
  total: number;
}

export class SearchResponse {
  @ApiProperty({ enum: ALL_CONFIGS })
  config: RetrievalConfig;

  @ApiProperty({ type: 'integer' })
  k: number;

  @ApiProperty({ type: [SearchResult] })
  results: SearchResult[];

  @ApiProperty({ type: SearchTimings, description: 'Milliseconds, measured in ml-serve.' })
  timingsMs: Partial<Record<TimingKey, number>>;

  @ApiProperty({ type: LicenseDto })
  license: LicenseDto;
}
