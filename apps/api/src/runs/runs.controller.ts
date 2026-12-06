import { Controller, Get, HttpStatus, Param, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiErrors } from '../common/api-docs';
import { ApiError } from '../common/errors';
import {
  CompareRunsQuery,
  DEFAULT_CUTOFF_K,
  DEFAULT_PAGE_SIZE,
  LatestRuns,
  LatestRunsQuery,
  ListRunsQuery,
  RunComparison,
  RunDetail,
  RunIdParam,
  RunPage,
  RunResultsPage,
  RunResultsQuery,
} from './runs.dto';
import { RunsRepository } from './runs.repository';

const notFound = () => new ApiError(HttpStatus.NOT_FOUND, 'not_found', 'Not found.');

/** Read-only eval dashboard (plan.md section 8, ADR-014). Only complete runs are visible.
 * Static routes are declared before `:id` so `latest` and `compare` never reach it. */
@ApiTags('runs')
@Controller('api/runs')
export class RunsController {
  constructor(private readonly repo: RunsRepository) {}

  @Get()
  @ApiOperation({ summary: 'Complete eval runs, newest first, paginated.' })
  @ApiOkResponse({ type: RunPage })
  @ApiErrors(400, 429, 503)
  list(@Query() q: ListRunsQuery): Promise<RunPage> {
    return this.repo.list({
      kind: q.kind,
      subset: q.subset,
      page: q.page ?? 1,
      pageSize: q.pageSize ?? DEFAULT_PAGE_SIZE,
    });
  }

  @Get('latest')
  @ApiOperation({
    summary: 'Newest complete retrieval run per config: the main dashboard table.',
  })
  @ApiOkResponse({ type: LatestRuns })
  @ApiErrors(400, 429, 503)
  async latest(@Query() q: LatestRunsQuery): Promise<LatestRuns> {
    return { items: await this.repo.latest(q.subset) };
  }

  @Get('compare')
  @ApiOperation({ summary: 'Metric deltas (b - a) of two runs, overall and by question type.' })
  @ApiOkResponse({ type: RunComparison })
  @ApiErrors(400, 404, 429, 503)
  async compare(@Query() q: CompareRunsQuery): Promise<RunComparison> {
    const [a, b] = q.ids.split(',');
    const found = await this.repo.compare(a, b);
    if (!found) throw notFound();
    return found;
  }

  @Get(':id')
  @ApiOperation({ summary: 'One complete run with metrics by question type.' })
  @ApiOkResponse({ type: RunDetail })
  @ApiErrors(400, 404, 429, 503)
  async get(@Param() p: RunIdParam): Promise<RunDetail> {
    const run = await this.repo.byId(p.id);
    if (!run) throw notFound();
    return run;
  }

  @Get(':id/results')
  @ApiOperation({
    summary: 'Failure explorer: per-question results with gold ranks and the ranked list.',
  })
  @ApiOkResponse({ type: RunResultsPage })
  @ApiErrors(400, 404, 429, 503)
  async results(@Param() p: RunIdParam, @Query() q: RunResultsQuery): Promise<RunResultsPage> {
    const page = await this.repo.results(p.id, {
      type: q.type,
      missed: q.missed,
      k: q.k ?? DEFAULT_CUTOFF_K,
      page: q.page ?? 1,
      pageSize: q.pageSize ?? DEFAULT_PAGE_SIZE,
    });
    if (!page) throw notFound();
    return page;
  }
}
