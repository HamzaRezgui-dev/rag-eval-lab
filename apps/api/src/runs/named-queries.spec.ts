import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNS_QUERY_NAMES, loadRunsQueries, parseNamedQueries } from './named-queries';

// One source of truth: the api's copy must be byte-identical to the file apps/ml runs as
// api_ro in its integration suite (apps/ml/tests/integration/test_runs_queries.py).
const ML_FILE = join(__dirname, '..', '..', '..', 'ml', 'tests', 'contract', 'runs_queries.sql');
const API_FILE = join(__dirname, 'runs_queries.sql');

describe('runs_queries.sql (shared with apps/ml)', () => {
  it('is byte-identical to apps/ml/tests/contract/runs_queries.sql', () => {
    expect(readFileSync(API_FILE, 'utf8')).toBe(readFileSync(ML_FILE, 'utf8'));
  });

  it('holds exactly the queries the repository uses', () => {
    const names = [...parseNamedQueries(readFileSync(API_FILE, 'utf8')).keys()].sort();
    expect(names).toEqual([...RUNS_QUERY_NAMES].sort());
  });

  it('uses bind parameters only: $1..$n, contiguous, no template markers', () => {
    const queries = loadRunsQueries(API_FILE);
    for (const [name, sql] of Object.entries(queries)) {
      const used = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort(
        (a, b) => a - b,
      );
      expect({ name, used }).toEqual({ name, used: used.map((_, i) => i + 1) });
      expect(sql).not.toMatch(/\$\{|%s/);
    }
  });

  it('declares the parameter counts the repository passes', () => {
    const q = loadRunsQueries(API_FILE);
    const count = (sql: string) => new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => m[1])).size;
    expect({
      list_runs: count(q.list_runs),
      count_runs: count(q.count_runs),
      latest_runs: count(q.latest_runs),
      get_run: count(q.get_run),
      compare_runs: count(q.compare_runs),
      run_results: count(q.run_results),
      count_run_results: count(q.count_run_results),
      missed_summary: count(q.missed_summary),
    }).toEqual({
      list_runs: 4,
      count_runs: 2,
      latest_runs: 1,
      get_run: 1,
      compare_runs: 2,
      run_results: 6,
      count_run_results: 4,
      missed_summary: 2,
    });
  });
});

describe('parseNamedQueries', () => {
  it('drops comment lines and the trailing semicolon, keeps the SQL lines', () => {
    const parsed = parseNamedQueries(
      '-- header\n\n-- name: a_b\n-- doc line\nSELECT 1\nFROM t;\n\n-- name: c\nSELECT $1::int;\n',
    );
    expect([...parsed.entries()]).toEqual([
      ['a_b', 'SELECT 1\nFROM t'],
      ['c', 'SELECT $1::int'],
    ]);
  });

  it('rejects duplicates, empty bodies and odd names', () => {
    expect(() => parseNamedQueries('-- name: a\nSELECT 1;\n-- name: a\nSELECT 2;')).toThrow(
      /duplicate/,
    );
    expect(() => parseNamedQueries('-- name: a\n-- only a comment\n')).toThrow(/malformed/);
    expect(() => parseNamedQueries('-- name: a; DROP\nSELECT 1;')).toThrow(/malformed/);
  });

  it('fails loudly at load time when a query the repository needs is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-sql-'));
    try {
      const partial = join(dir, 'partial.sql');
      writeFileSync(partial, '-- name: list_runs\nSELECT 1;\n');
      expect(() => loadRunsQueries(partial)).toThrow(/runs query missing: count_runs/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
