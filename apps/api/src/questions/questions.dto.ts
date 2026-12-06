import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const QUESTION_TYPES = ['bridge', 'comparison'] as const;
export const SUBSETS = ['ci', 'dev2000', 'gen200', 'full'] as const;
export const PAGE_SIZE = 20;

export class ListQuestionsQuery {
  @ApiPropertyOptional({ enum: QUESTION_TYPES })
  @IsOptional()
  @IsIn(QUESTION_TYPES)
  type?: (typeof QUESTION_TYPES)[number];

  @ApiPropertyOptional({ enum: SUBSETS })
  @IsOptional()
  @IsIn(SUBSETS)
  subset?: (typeof SUBSETS)[number];

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description: 'true: one random question matching the filters (page is ignored).',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  random?: 'true' | 'false';

  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 500, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page?: number;
}

export class QuestionItem {
  @ApiProperty({ description: 'HotpotQA question id (24 hex chars).' })
  id: string;

  @ApiProperty()
  text: string;

  @ApiProperty({ enum: QUESTION_TYPES })
  type: string;
}

export class QuestionPage {
  @ApiProperty({ type: [QuestionItem], description: `${PAGE_SIZE} per page.` })
  items: QuestionItem[];

  @ApiProperty({ type: 'integer' })
  page: number;

  @ApiProperty({ type: 'integer' })
  total: number;
}

export class GoldParagraph {
  @ApiProperty({ type: 'integer' })
  chunkId: number;

  @ApiProperty()
  title: string;

  @ApiProperty({ type: [Number] })
  sentIds: number[];
}

export class QuestionDetail extends QuestionItem {
  @ApiProperty()
  answer: string;

  @ApiProperty({ type: [GoldParagraph] })
  gold: GoldParagraph[];
}
