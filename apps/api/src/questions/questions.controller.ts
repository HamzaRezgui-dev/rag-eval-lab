import { Controller, Get, HttpStatus, Param, Query } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { QUESTION_ID_PATTERN } from '../search/search.dto';
import { ListQuestionsQuery, type QuestionDetail, type QuestionPage } from './questions.dto';
import { QuestionsRepository } from './questions.repository';

@Controller('api/questions')
export class QuestionsController {
  constructor(private readonly repo: QuestionsRepository) {}

  @Get()
  list(@Query() q: ListQuestionsQuery): Promise<QuestionPage> {
    return this.repo.list({
      type: q.type,
      subset: q.subset,
      random: q.random === 'true',
      page: q.page ?? 1,
    });
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<QuestionDetail> {
    if (!QUESTION_ID_PATTERN.test(id)) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'invalid_request', 'Request validation failed.');
    }
    const found = await this.repo.byId(id);
    if (!found) throw new ApiError(HttpStatus.NOT_FOUND, 'not_found', 'Not found.');
    return found;
  }
}
