import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { ApiError } from '../common/errors';
import { SERVE_SUBSETS, loadConfig } from '../config';
import {
  HOTPOTQA_ADAPTER_NAME,
  SERVED_CORPUS_SQL,
  ServedCorpus,
  pickServed,
} from './served-corpus';

const ML_SRC = join(__dirname, '..', '..', '..', 'ml', 'src', 'rag_eval_ml');

describe('served corpus = ml-serve rule (ADR-036, contract with apps/ml)', () => {
  it('uses the same SQL as ml resolve_corpus, placeholders aside', () => {
    const py = readFileSync(join(ML_SRC, 'retrieval', 'corpus.py'), 'utf8');
    const m = /SERVED_CORPUS_SQL = """\n([\s\S]*?)"""/.exec(py);
    expect(m).not.toBeNull();
    const ml = m![1]
      .replace(/%\(name\)s/g, '$1')
      .replace(/%\(subset\)s/g, '$2')
      .trim();
    expect(SERVED_CORPUS_SQL.trim()).toBe(ml);
  });

  it('accepts exactly the subsets ml accepts for SERVE_SUBSET', () => {
    const py = readFileSync(join(ML_SRC, 'subsets.py'), 'utf8');
    const m = /SUBSET_SIZES: [^=]+= \{([^}]*)\}/.exec(py);
    expect(m).not.toBeNull();
    const keys = [...m![1].matchAll(/"([a-z0-9]+)":/g)].map((k) => k[1]);
    expect([...SERVE_SUBSETS].sort()).toEqual(keys.sort());
  });

  it('uses the same adapter name as ml', () => {
    const py = readFileSync(join(ML_SRC, 'adapters', 'hotpotqa.py'), 'utf8');
    expect(py).toContain(`ADAPTER_NAME = "${HOTPOTQA_ADAPTER_NAME}"`);
  });
});

// The same cases ml checks in apps/ml/tests/unit/test_served_corpus_contract.py.
interface ServedCases {
  serve_subset: { raw: string | null; expect: string | null }[];
  pick: { rows: number[]; expect: number | 'none' | 'ambiguous' }[];
}
const CASES = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', '..', 'ml', 'tests', 'contract', 'served_corpus_cases.json'),
    'utf8',
  ),
) as ServedCases;

describe('shared served-corpus cases (apps/ml/tests/contract/served_corpus_cases.json)', () => {
  it.each(CASES.serve_subset.map((c) => [JSON.stringify(c.raw), c] as const))(
    'SERVE_SUBSET %s',
    (_name, c) => {
      const env = c.raw === null ? {} : { SERVE_SUBSET: c.raw };
      if (c.expect === 'error') {
        expect(() => loadConfig(env)).toThrow(/SERVE_SUBSET/);
      } else {
        expect(loadConfig(env).serveSubset).toBe(c.expect);
      }
    },
  );

  it.each(CASES.pick.map((c) => [JSON.stringify(c.rows), c] as const))(
    'ready corpora %s',
    (_name, c) => {
      expect(pickServed(c.rows.map((id) => ({ id })))).toBe(c.expect);
    },
  );

  it('the case file covers every outcome', () => {
    const outcomes = new Set(CASES.pick.map((c) => typeof c.expect));
    expect(outcomes).toEqual(new Set(['number', 'string']));
    expect(CASES.serve_subset.some((c) => c.expect === 'error')).toBe(true);
    expect(CASES.serve_subset.some((c) => c.expect === null)).toBe(true);
  });
});

describe('pickServed', () => {
  it('one ready corpus is served; none or several is a problem, never a guess', () => {
    expect(pickServed([{ id: 7 }])).toBe(7);
    expect(pickServed([])).toBe('none');
    expect(pickServed([{ id: 1 }, { id: 2 }])).toBe('ambiguous');
  });
});

describe('ServedCorpus', () => {
  const make = (rows: { id: number; subset: string }[], serveSubset: string | null) => {
    const calls: unknown[][] = [];
    const pool = {
      query: (sql: string, params: unknown[]) => {
        calls.push([sql, params]);
        return Promise.resolve({ rows });
      },
    };
    const served = new ServedCorpus(pool as unknown as Pool, { ...loadConfig({}), serveSubset });
    return { served, calls };
  };

  it('passes the adapter name and SERVE_SUBSET as parameters', async () => {
    const { served, calls } = make([{ id: 4, subset: 'ci' }], 'ci');
    await expect(served.id()).resolves.toBe(4);
    expect(calls).toEqual([[SERVED_CORPUS_SQL, [HOTPOTQA_ADAPTER_NAME, 'ci']]]);
  });

  it('unset SERVE_SUBSET is a NULL parameter (any subset, exactly one row)', async () => {
    const { served, calls } = make([{ id: 4, subset: 'ci' }], null);
    await served.id();
    expect(calls[0][1]).toEqual([HOTPOTQA_ADAPTER_NAME, null]);
  });

  it.each([
    ['no ready corpus', []],
    [
      'two ready corpora',
      [
        { id: 1, subset: 'ci' },
        { id: 2, subset: 'full' },
      ],
    ],
  ])('%s -> 503 corpus_unavailable, Retry-After 5, no subsets in the body', async (_n, rows) => {
    const { served } = make(rows, null);
    const err = await served.id().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'corpus_unavailable', retryAfterS: 5 });
    expect((err as ApiError).getStatus()).toBe(503);
    expect(JSON.stringify((err as ApiError).getResponse())).not.toMatch(/full|ci/);
  });
});
