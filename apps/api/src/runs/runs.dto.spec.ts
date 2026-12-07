import type { ArgumentMetadata } from '@nestjs/common';
import { StrictValidationPipe } from '../common/strict-validation.pipe';
import { CompareRunsQuery, ListRunsQuery, RunIdParam, RunResultsQuery } from './runs.dto';

// The same pipe options as the app (app.module.ts).
const pipe = new StrictValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  validationError: { target: false, value: false },
});

const A = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
const B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function run(metatype: ArgumentMetadata['metatype'], type: 'query' | 'param', value: unknown) {
  return pipe.transform(value, { metatype, type, data: undefined });
}

describe('ListRunsQuery', () => {
  it('accepts filters and converts page numbers', async () => {
    await expect(
      run(ListRunsQuery, 'query', {
        kind: 'retrieval',
        subset: 'dev2000',
        page: '2',
        pageSize: '50',
      }),
    ).resolves.toMatchObject({ kind: 'retrieval', subset: 'dev2000', page: 2, pageSize: 50 });
    await expect(run(ListRunsQuery, 'query', {})).resolves.toEqual({});
  });

  it.each<Record<string, unknown>>([
    { pageSize: '51' },
    { pageSize: '0' },
    { page: '0' },
    { page: '501' },
    { page: '1.5' },
    { page: '1e3' },
    { kind: 'training' },
    { subset: 'dev2000; DROP TABLE eval_run' },
    { sort: 'created_at' },
    { constructor: 'x' },
  ])('rejects %j with 400', async (q) => {
    await expect(run(ListRunsQuery, 'query', q)).rejects.toMatchObject({ status: 400 });
  });
});

describe('CompareRunsQuery', () => {
  it('accepts exactly two UUIDs and lowercases them', async () => {
    await expect(
      run(CompareRunsQuery, 'query', { ids: `${A.toUpperCase()},${B}` }),
    ).resolves.toMatchObject({ ids: `${A},${B}` });
  });

  it('accepts the same run twice (a self-comparison is all zeros, not an error)', async () => {
    await expect(run(CompareRunsQuery, 'query', { ids: `${A},${A}` })).resolves.toMatchObject({
      ids: `${A},${A}`,
    });
  });

  it.each<Record<string, unknown>>([
    {},
    { ids: '' },
    { ids: ',' },
    { ids: `${A},` },
    { ids: `,${B}` },
    { ids: `${A};${B}` },
    { ids: `${A},${B}\n` },
    { ids: `${A} ,${B}` },
    { ids: A },
    { ids: `${A},${B},${A}` },
    { ids: `${A}, ${B}` },
    { ids: `${A},not-a-uuid` },
    { ids: [A, B] },
    { ids: `${A},${B}`, extra: '1' },
  ])('rejects %j with 400', async (q) => {
    await expect(run(CompareRunsQuery, 'query', q)).rejects.toMatchObject({ status: 400 });
  });
});

describe('RunIdParam', () => {
  it('accepts a UUID', async () => {
    await expect(run(RunIdParam, 'param', { id: A })).resolves.toMatchObject({ id: A });
  });

  it.each([
    '1',
    `${A}x`,
    "' OR 1=1 --",
    `{${A}}`,
    A.replace(/-/g, ''),
    `${A}\n`,
    ` ${A}`,
    A.replace('0', 'g'),
    'latest',
  ])('rejects %p with 400', async (id) => {
    await expect(run(RunIdParam, 'param', { id })).rejects.toMatchObject({ status: 400 });
  });
});

describe('RunResultsQuery', () => {
  it('accepts the failure explorer filters', async () => {
    await expect(
      run(RunResultsQuery, 'query', { type: 'bridge', missed: 'both', k: '20', page: '3' }),
    ).resolves.toMatchObject({ type: 'bridge', missed: 'both', k: 20, page: 3 });
  });

  it('accepts the bounds exactly: k 1 and 20, page 500, pageSize 50', async () => {
    await expect(
      run(RunResultsQuery, 'query', { k: '1', page: '500', pageSize: '50' }),
    ).resolves.toMatchObject({ k: 1, page: 500, pageSize: 50 });
    await expect(run(RunResultsQuery, 'query', { k: '20' })).resolves.toMatchObject({ k: 20 });
  });

  it.each<Record<string, unknown>>([
    { k: '0' },
    { k: '21' },
    { k: '10.5' },
    { k: '-1' },
    { k: 'ten' },
    { k: ['5', '10'] },
    { page: '501' },
    { pageSize: '51' },
    { missed: 'all' },
    { missed: 'ONE' },
    { missed: 'none' },
    { type: 'yesno' },
    { qtype: 'bridge' },
  ])('rejects %j with 400', async (q) => {
    await expect(run(RunResultsQuery, 'query', q)).rejects.toMatchObject({ status: 400 });
  });
});
