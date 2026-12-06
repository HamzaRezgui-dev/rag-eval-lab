import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { withDbErrors } from '../db/db-errors';
import { PG_POOL } from '../db/db.module';
import { ServedCorpus } from '../db/served-corpus';
import { PAGE_SIZE, type QuestionDetail, type QuestionPage } from './questions.dto';

// Parameterized SQL only. Table names are unqualified: the role's search_path selects
// the schema (rag in dev/CI, rag_rN in production, ADR-022). $1 is always the served
// corpus id, resolved per request with ml-serve's rule (ServedCorpus, ADR-036).
const FILTER = `
  corpus_id = $1::int
  AND ($2::text IS NULL OR qtype = $2::text)
  AND ($3::text IS NULL OR $3::text = ANY (subsets))`;

const LIST_SQL = `SELECT external_id AS id, text, qtype AS type FROM question
  WHERE ${FILTER} ORDER BY id LIMIT ${PAGE_SIZE} OFFSET $4::int`;
const RANDOM_SQL = `SELECT external_id AS id, text, qtype AS type FROM question
  WHERE ${FILTER} ORDER BY random() LIMIT 1`;
const COUNT_SQL = `SELECT count(*)::int AS total FROM question WHERE ${FILTER}`;
const DETAIL_SQL = `SELECT q.id AS pk, q.external_id AS id, q.text, q.qtype AS type, q.answer
  FROM question q WHERE q.corpus_id = $1::int AND q.external_id = $2::text`;
const GOLD_SQL = `SELECT g.chunk_id AS "chunkId", c.title, g.supporting_sent_ids AS "sentIds"
  FROM question_gold g JOIN chunk c ON c.id = g.chunk_id
  WHERE g.question_id = $1::bigint ORDER BY g.chunk_id`;

export interface ListFilter {
  type?: string;
  subset?: string;
  random: boolean;
  page: number;
}

@Injectable()
export class QuestionsRepository {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly served: ServedCorpus,
  ) {}

  list(f: ListFilter): Promise<QuestionPage> {
    return withDbErrors(() => this.listRows(f));
  }

  byId(id: string): Promise<QuestionDetail | null> {
    return withDbErrors(() => this.detail(id));
  }

  private async listRows(f: ListFilter): Promise<QuestionPage> {
    const params = [await this.served.id(), f.type ?? null, f.subset ?? null];
    const [rows, count] = await Promise.all([
      f.random
        ? this.pool.query(RANDOM_SQL, params)
        : this.pool.query(LIST_SQL, [...params, (f.page - 1) * PAGE_SIZE]),
      this.pool.query<{ total: number }>(COUNT_SQL, params),
    ]);
    return {
      items: rows.rows as QuestionPage['items'],
      page: f.random ? 1 : f.page,
      total: count.rows[0]?.total ?? 0,
    };
  }

  private async detail(id: string): Promise<QuestionDetail | null> {
    const q = await this.pool.query<{
      pk: string;
      id: string;
      text: string;
      type: string;
      answer: string;
    }>(DETAIL_SQL, [await this.served.id(), id]);
    const row = q.rows[0];
    if (!row) return null;
    const gold = await this.pool.query<{ chunkId: string; title: string; sentIds: number[] }>(
      GOLD_SQL,
      [row.pk],
    );
    return {
      id: row.id,
      text: row.text,
      type: row.type,
      answer: row.answer,
      gold: gold.rows.map((g) => ({
        chunkId: Number(g.chunkId),
        title: g.title,
        sentIds: g.sentIds,
      })),
    };
  }
}
