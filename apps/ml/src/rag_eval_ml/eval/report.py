"""Markdown reports: ingest, one eval run, ANN check, and a per-subset summary.

Every number comes from the stored run or the command that produced it; nothing is
typed in by hand.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from psycopg import Connection

from rag_eval_ml.eval.metrics import BOTH_HIT_MIN_K
from rag_eval_ml.eval.runner import RunOutcome, max_metric_diff

GROUPS = ("overall", "bridge", "comparison")


def _fmt(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:.4f}"
    return str(v)


def metric_table(metrics: dict[str, Any], ks: Sequence[int]) -> str:
    cols = (
        [f"recall@{k}" for k in ks]
        + [f"hit@{k}" for k in ks]
        + [f"both_hit@{k}" for k in ks if k >= BOTH_HIT_MIN_K]
        + ["mrr", "ndcg@10"]
    )
    lines = ["| metric | " + " | ".join(GROUPS) + " |", "|---|" + "---|" * len(GROUPS)]
    lines.append("| n | " + " | ".join(str(metrics.get(g, {}).get("n", "")) for g in GROUPS) + " |")
    for c in cols:
        lines.append(
            f"| {c} | " + " | ".join(_fmt(metrics.get(g, {}).get(c, "")) for g in GROUPS) + " |"
        )
    return "\n".join(lines)


def run_report(outcome: RunOutcome) -> str:
    r = outcome.record
    m = outcome.metrics
    lines = [
        f"# Retrieval run `{outcome.config.name}` "
        f"({mode_label(outcome.config.search_mode, outcome.config.canonical())}) "
        f"on `{outcome.subset}`",
        "",
        f"- run id: `{outcome.run_id}`",
        f"- config: `{r['config_name']}` ({outcome.config.description})",
        f"- config_hash: `{r['config_hash']}`",
        f"- search mode: `{r['search_mode']}`"
        + (f", ef_search {outcome.config.ef_search}" if outcome.config.ef_search else ""),
        f"- depth: {outcome.config.depth} (MRR@{outcome.config.depth}); ranked lists stored to "
        f"{outcome.config.store_top}",
        f"- corpus: id {r['corpus_id']}, {r['corpus_size']} chunks, "
        f"corpus_hash `{r['corpus_hash']}`",
        f"- questions: {r['n_questions']}",
        f"- code_version: `{r['code_version']}`",
        f"- model_revisions: `{r['model_revisions']}`",
        f"- embeddings_hashes: `{r['embeddings_hashes']}`",
        f"- host: `{r['host']}`",
        f"- run_key: `{r['run_key']}`",
        f"- duration: {r.get('duration_ms')} ms; per-query latency (this host) "
        f"p50 {m['latency_ms']['p50']} ms, p95 {m['latency_ms']['p95']} ms",
        f"- ranx cross-check: `{m['ranx_check']}`",
        "",
        metric_table(m, outcome.config.ks),
        "",
    ]
    if outcome.same_key_runs:
        same = "same graph, " if r["search_mode"] == "hnsw" else ""
        lines.append(f"Earlier runs with the same run_key ({same}expected identical):")
        lines.append("")
        for prev in outcome.same_key_runs:
            d = max_metric_diff(m, prev["metrics"])
            verdict = "identical" if d == 0 else f"DIFFERENT: max abs metric diff {d:.6f}"
            lines.append(f"- `{prev['id']}` ({prev['created_at']}): {verdict}")
        lines.append("")
    if outcome.rebuilt_index_runs:
        lines.append(
            "Runs on another build of the same HNSW index (rebuilt index; tolerance per "
            "group: max(3 questions, 1% of the group) worth of change):"
        )
        lines.append("")
        for prev in outcome.rebuilt_index_runs:
            verdict = "within tolerance" if prev["within_tolerance"] else "OUTSIDE tolerance"
            per_group = "; ".join(
                f"{g} n={x['n']} diff {x['max_abs_diff']:.6f} / tol {x['tolerance']:.6f}"
                for g, x in prev["groups"].items()
            )
            lines.append(f"- `{prev['id']}` ({prev['created_at']}): {verdict} ({per_group})")
        lines.append("")
    return "\n".join(lines)


def ingest_report_md(report: dict[str, Any]) -> str:
    lines = [
        f"# Ingest report: `{report['subset']}`",
        "",
        f"- dataset revision: `{report['dataset_revision']}`",
        f"- corpus_hash: `{report['corpus_hash']}`",
        f"- questions: {report['n_questions']} ({report['by_type']})",
        f"- paragraph slots seen: {report['n_paragraphs_seen']}",
        f"- documents after dedup: {report['n_documents']} "
        f"({report['n_duplicates_merged']} duplicates merged)",
        f"- titles with differing text (kept as separate documents): "
        f"{report['titles_with_differing_text']}",
        f"- gold links: {report.get('n_gold_links')}; supporting facts with a missing title: "
        f"{report['gold_missing_title']}; invalid sentence ids: {report['gold_invalid_sent_id']}",
        "- result: "
        + ("dry run, not loaded" if report.get("dry_run") else (report.get("skipped") or "loaded")),
        f"- container peak memory: {report.get('container_mem_peak_mb')} MB",
        "",
    ]
    titles = report.get("differing_text_titles") or []
    if titles:
        shown = ", ".join(f"`{t}`" for t in titles[:20])
        more = f" and {len(titles) - 20} more" if len(titles) > 20 else ""
        lines += [f"Titles with differing text: {shown}{more}", ""]
    tokens = report.get("tokens")
    if tokens:
        lines += [
            "Token lengths of the embedded document text (`title. paragraph`):",
            "",
            "| tokenizer | n | min | p50 | p90 | p99 | max | mean | limit | over limit |",
            "|---|---|---|---|---|---|---|---|---|---|",
        ]
        labels = {
            "bge": "bge-small-en-v1.5 (with special tokens)",
            "granite": "granite-embedding-small-english-r2 (with special tokens)",
            "gen": "granite-4.0-micro generator (no special tokens)",
        }
        for name, d in tokens.items():
            limit = d.get("max_tokens", d.get("passage_cap"))
            over = d.get("truncated", d.get("over_passage_cap"))
            lines.append(
                f"| {labels[name]} | {d['n']} | {d['min']} | {d['p50']} | {d['p90']} | "
                f"{d['p99']} | {d['max']} | {d['mean']} | {limit} | {over} |"
            )
        lines += [
            "",
            "Limits: bge truncates at 512 tokens, granite-r2 at 8192; the generator column "
            "counts passages over the 256-token per-passage prompt cap (ADR-026).",
            f"Tokenizer revisions: `{report.get('tokenizer_revisions')}`",
            "",
        ]
    return "\n".join(lines)


def ann_report_md(result: dict[str, Any]) -> str:
    rows = result["rows"]
    keys = [k for k in rows[0] if k != "ef_search"] if rows else []
    lines = [
        f"# ANN vs exact: `{result['embedder']}` on `{result['subset']}`",
        "",
        f"- questions: {result['n_questions']}, vectors: {result['n_vectors']}",
        f"- index: `{result['index_params']}`",
        f"- exact search: p50 {result['exact_p50_ms']} ms, mean {result['exact_mean_ms']} ms",
        "",
        "| ef_search | " + " | ".join(keys) + " |",
        "|---|" + "---|" * len(keys),
    ]
    for row in rows:
        lines.append(f"| {row['ef_search']} | " + " | ".join(str(row[k]) for k in keys) + " |")
    lines.append("")
    return "\n".join(lines)


SUMMARY_SQL = """
SELECT DISTINCT ON (r.config_name, r.search_mode, r.config_hash)
       r.id, r.config_name, r.search_mode, r.config, r.metrics, r.created_at, r.code_version,
       r.corpus_size, r.corpus_hash, r.n_questions, r.live_available, r.host
FROM eval_run r JOIN corpus c ON c.id = r.corpus_id
WHERE r.subset = %(subset)s AND r.status = 'complete' AND r.kind = 'retrieval'
ORDER BY r.config_name, r.search_mode, r.config_hash, r.created_at DESC
"""
UNFINISHED_SQL = """
SELECT count(*) FILTER (WHERE status = 'running'), count(*) FILTER (WHERE status = 'failed')
FROM eval_run WHERE subset = %(subset)s AND kind = 'retrieval'
"""


def mode_label(search_mode: str, config: dict[str, Any]) -> str:
    """What tells two runs of the same config name apart in a table: the search mode, the
    HNSW ef_search, and for hybrid the RRF parameters and the rerank depth. Two configs
    share a name on purpose (hybrid exact/hnsw, hybrid_rerank top 10/20): the name is
    what the dashboard groups by, the config hash is what makes them different."""
    parts = [search_mode]
    if config.get("ef_search"):
        parts.append(f"ef={config['ef_search']}")
    if config.get("rrf_k"):
        parts.append(f"rrf k={config['rrf_k']} cand={config.get('candidates')}")
    rerank = config.get("rerank")
    if rerank:
        parts.append(f"rerank top {rerank.get('top_n')}")
    return ", ".join(parts)


def summary_md(conn: Connection, subset: str, ks: Sequence[int] = (1, 2, 5, 10, 20)) -> str:
    runs = conn.execute(SUMMARY_SQL, {"subset": subset}).fetchall()
    running, failed = conn.execute(UNFINISHED_SQL, {"subset": subset}).fetchone()
    lines = [f"# Retrieval runs on `{subset}` (latest complete run per config)", ""]
    if running or failed:
        lines += [
            f"Not shown: {running} run(s) still marked `running` (interrupted or in progress) "
            f"and {failed} failed run(s); only `complete` runs count.",
            "",
        ]
    if not runs:
        return "\n".join([*lines, "No complete runs.", ""])
    first = runs[0]
    lines += [
        f"- corpus: {first[7]} chunks, corpus_hash `{first[8]}`; questions: {first[9]}",
        f"- host: `{first[11].get('label')}`, {first[11].get('cpu_model')}",
        "",
    ]
    for group in GROUPS:
        cols = (
            [f"recall@{k}" for k in ks]
            + [f"hit@{k}" for k in ks]
            + [f"both_hit@{k}" for k in ks if k >= BOTH_HIT_MIN_K]
            + ["mrr", "ndcg@10"]
        )
        lines += [
            f"## {group}",
            "",
            "| config | mode | n | " + " | ".join(cols) + " |",
            "|---|---|---|" + "---|" * len(cols),
        ]
        for r in runs:
            m = r[4].get(group, {})
            mode = mode_label(r[2], r[3])
            lines.append(
                f"| {r[1]} | {mode} | {m.get('n', '')} | "
                + " | ".join(_fmt(m.get(c, "")) for c in cols)
                + " |"
            )
        lines.append("")
    lines += [
        "## Runs",
        "",
        "| config | mode | run id | created | code | live | p50 ms | ranx |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for r in runs:
        lines.append(
            f"| {r[1]} | {mode_label(r[2], r[3])} | `{r[0]}` | "
            f"{r[5]:%Y-%m-%d %H:%M} | `{r[6][:12]}` | "
            f"{'yes' if r[10] else 'offline only'} | {r[4]['latency_ms']['p50']} | "
            f"{r[4]['ranx_check']['status']} |"
        )
    lines.append("")
    return "\n".join(lines)
