import { Controller, Get, HttpStatus, Param, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiErrors } from '../common/api-docs';
import { ApiError } from '../common/errors';
import { QUESTION_ID_PATTERN } from '../search/search.dto';
import { ListQuestionsQuery, QuestionDetail, QuestionPage } from './questions.dto';
import { QuestionsRepository } from './questions.repository';

@ApiTags('questions')
@Controller('api/questions')
export class QuestionsController {
  constructor(private readonly repo: QuestionsRepository) {}

  @Get()
  @ApiOperation({ summary: 'HotpotQA questions of the served corpus, 20 per page.' })
  @ApiOkResponse({ type: QuestionPage })
  @ApiErrors(400, 422, 429, 503)
  list(@Query() q: ListQuestionsQuery): Promise<QuestionPage> {
    return this.repo.list({
      type: q.type,
      subset: q.subset,
      random: q.random === 'true',
      page: q.page ?? 1,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'One question with its answer and gold paragraphs.' })
  @ApiParam({ name: 'id', schema: { type: 'string', pattern: QUESTION_ID_PATTERN.source } })
  @ApiOkResponse({ type: QuestionDetail })
  @ApiErrors(400, 404, 422, 429, 503)
  async get(@Param('id') id: string): Promise<QuestionDetail> {
    if (!QUESTION_ID_PATTERN.test(id)) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'invalid_request', 'Request validation failed.');
    }
    const found = await this.repo.byId(id);
    if (!found) throw new ApiError(HttpStatus.NOT_FOUND, 'not_found', 'Not found.');
    return found;
  }
}
