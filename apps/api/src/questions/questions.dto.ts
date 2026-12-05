import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const QUESTION_TYPES = ['bridge', 'comparison'] as const;
export const SUBSETS = ['ci', 'dev2000', 'gen200', 'full'] as const;
export const PAGE_SIZE = 20;

export class ListQuestionsQuery {
  @IsOptional()
  @IsIn(QUESTION_TYPES)
  type?: (typeof QUESTION_TYPES)[number];

  @IsOptional()
  @IsIn(SUBSETS)
  subset?: (typeof SUBSETS)[number];

  @IsOptional()
  @IsIn(['true', 'false'])
  random?: 'true' | 'false';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page?: number;
}

export interface QuestionItem {
  id: string;
  text: string;
  type: string;
}

export interface QuestionPage {
  items: QuestionItem[];
  page: number;
  total: number;
}

export interface QuestionDetail extends QuestionItem {
  answer: string;
  gold: { chunkId: number; title: string; sentIds: number[] }[];
}
