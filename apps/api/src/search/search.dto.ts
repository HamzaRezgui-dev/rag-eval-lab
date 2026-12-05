import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { normalizeQuestion } from '../common/text';
import { CodePointLength, MaxUtf8Bytes } from '../common/validators';
import { ALL_CONFIGS, type RetrievalConfig } from '../config';

export const QUESTION_ID_PATTERN = /^[0-9a-f]{24}$/;

export class SearchDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeQuestion(value) : value,
  )
  @IsString()
  @CodePointLength(3, 300)
  @MaxUtf8Bytes(600)
  question: string;

  @IsIn(ALL_CONFIGS)
  config: RetrievalConfig;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  k?: number;

  @IsOptional()
  @Matches(QUESTION_ID_PATTERN)
  questionId?: string;
}
