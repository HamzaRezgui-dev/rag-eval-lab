import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { normalizeQuestion } from '../common/text';
import { CodePointLength, MaxUtf8Bytes } from '../common/validators';
import { ALL_CONFIGS, type RetrievalConfig } from '../config';
import { QUESTION_ID_PATTERN } from '../search/search.dto';
import { LIMITS } from './prompt';

/**
 * Body of POST /api/ask and POST /internal/answer: exactly these four fields (EXP-10,
 * EXP-11). The strict pipe rejects any other key with 400 before anything else runs, so
 * no llama.cpp field (n_probs, grammar, n_discard, ...) can ever be passed through.
 */
export class AskDto {
  @ApiProperty({
    minLength: 3,
    maxLength: 300,
    description:
      'Same rules as /api/search (normalized, 3..300 code points, <= 600 UTF-8 bytes), ' +
      'plus at most 96 generator tokens after prompt sanitization (422 question_too_long). ' +
      'With questionId it must equal the dataset text of that question (422 ' +
      'question_mismatch): the prompt always uses the dataset text.',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeQuestion(value) : value,
  )
  @IsString()
  @CodePointLength(3, 300)
  @MaxUtf8Bytes(600)
  question: string;

  @ApiProperty({ enum: ALL_CONFIGS, description: 'A live retrieval config (as /api/search).' })
  @IsIn(ALL_CONFIGS)
  config: RetrievalConfig;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: LIMITS.kMax,
    default: 3,
    description: 'Passages retrieved for the prompt (k_gen, ADR-026).',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(LIMITS.kMax)
  k?: number;

  @ApiPropertyOptional({
    pattern: QUESTION_ID_PATTERN.source,
    description: 'HotpotQA question id: gold flags in retrieval, gold answer in done.',
  })
  @IsOptional()
  @Matches(QUESTION_ID_PATTERN)
  questionId?: string;
}

export const DEFAULT_K_GEN = 3;
