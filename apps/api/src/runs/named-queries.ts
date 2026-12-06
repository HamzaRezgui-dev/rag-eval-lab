import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every query the runs repository uses. Loading fails at startup if one is missing. */
export const RUNS_QUERY_NAMES = [
  'list_runs',
  'count_runs',
  'latest_runs',
  'get_run',
  'compare_runs',
  'run_results',
  'count_run_results',
  'missed_summary',
] as const;
export type RunsQueryName = (typeof RUNS_QUERY_NAMES)[number];

/**
 * Splits a file of `-- name: <id>` blocks into {id: sql}. Comment lines are dropped and a
 * trailing semicolon removed. Same rule as apps/ml/tests/integration/test_runs_queries.py,
 * which runs every query in this file as api_ro.
 */
export function parseNamedQueries(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of text.split(/^-- name: /m).slice(1)) {
    const nl = block.indexOf('\n');
    const name = (nl === -1 ? block : block.slice(0, nl)).trim();
    const body = nl === -1 ? '' : block.slice(nl + 1);
    const sql = body
      .split('\n')
      .filter((line) => !line.startsWith('--'))
      .join('\n')
      .trim()
      .replace(/;$/, '');
    if (!/^[a-z_]+$/.test(name) || !sql) throw new Error(`malformed named query: ${name}`);
    if (out.has(name)) throw new Error(`duplicate named query: ${name}`);
    out.set(name, sql);
  }
  return out;
}

/** The runs queries, read once from runs_queries.sql next to this file. That file is a
 * byte-for-byte copy of apps/ml/tests/contract/runs_queries.sql (checked by a unit test). */
export function loadRunsQueries(
  file = join(__dirname, 'runs_queries.sql'),
): Record<RunsQueryName, string> {
  const parsed = parseNamedQueries(readFileSync(file, 'utf8'));
  const out = {} as Record<RunsQueryName, string>;
  for (const name of RUNS_QUERY_NAMES) {
    const sql = parsed.get(name);
    if (!sql) throw new Error(`runs query missing: ${name}`);
    out[name] = sql;
  }
  return out;
}
