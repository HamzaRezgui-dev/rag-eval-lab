"""Command line entry point: `python -m rag_eval_ml <command>` (`ml <command>` in docs).

serve                                  run ml-serve (FastAPI, one uvicorn worker)
fetch [--what dataset bge granite gen-tokenizer reranker hhem flan-t5-base | gen]
                                       download pinned files, verify sha256 (needs egress;
                                       no database credentials). `all` (default) excludes
                                       the generator GGUF; `gen` fetches only that (llm-init)
ingest --subset ci|dev2000|full        load a subset (ops role). ci reads the committed
                                       fixture; dev2000/full read the pinned Parquet file
embed --embedder bge|granite --subset S
                                       vectors for chunks and questions, then HNSW (ops)
index --embedder E --subset S          rebuild the HNSW index of an embedding set (ops)
eval retrieval --config NAME --subset S
                                       one stored run + Markdown report (ops)
eval ann --embedder E --subset S --ef 40,100,200
                                       HNSW vs exact overlap per ef_search
eval summary --subset S                Markdown table of the latest run per config
eval compare-runs --a ID --b ID        per-question better/worse/tie counts and the exact
                                       sign test between two stored runs
eval gate --baseline eval/baselines/ci.json [--write-baseline]
                                       ci regression gate: ingest + embed the ci fixture,
                                       run fts, dense:bge and hybrid with exact search,
                                       compare with the baseline (exit 1 on regression)
db-sizes                               table and index sizes (pg_relation_size)
compare-fts --k 10                     AND vs OR FTS on the ingested questions (read-only)
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any

from rag_eval_ml.subsets import SUBSET_SIZES


def _setup_logging() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(message)s")


def _print(obj: Any) -> None:
    print(json.dumps(obj, indent=2, sort_keys=True, default=str))


def _write_report(args: argparse.Namespace, name: str, text: str) -> None:
    """Write to --report-dir (default $REPORT_DIR); print the path, or the text if unset."""
    target = args.report_dir or os.environ.get("REPORT_DIR")
    if not target:
        print(text)
        return
    path = Path(target) / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"report: {path}", file=sys.stderr)


def _cache() -> Path:
    from rag_eval_ml.hub import default_cache_dir

    return default_cache_dir()


def _threads(args: argparse.Namespace) -> int:
    return args.threads or int(os.environ.get("EMBED_THREADS", "0")) or (os.cpu_count() or 1)


def _connect(autocommit: bool):
    import psycopg
    from pgvector.psycopg import register_vector

    conn = psycopg.connect("", application_name="ml-cli", autocommit=autocommit)
    register_vector(conn)
    return conn


def _corpus_id(conn, subset: str) -> int:
    from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME

    row = conn.execute(
        "SELECT id FROM corpus WHERE name = %s AND subset = %s AND status = 'ready'",
        (ADAPTER_NAME, subset),
    ).fetchone()
    if row is None:
        raise SystemExit(f"subset {subset!r} is not ingested")
    return int(row[0])


def cmd_serve(_: argparse.Namespace) -> int:
    import uvicorn

    from rag_eval_ml.api.app import create_app

    uvicorn.run(
        create_app(),
        host=os.environ.get("HOST", "0.0.0.0"),  # noqa: S104 (internal network only)
        port=int(os.environ.get("PORT", "8000")),
        workers=1,
        access_log=False,
        server_header=False,
        log_config=None,
    )
    return 0


def fetch_names(what: list[str]) -> list[str]:
    """`all` = every pin except the generator GGUF (`gen`, ~2.1 GB, own volume); `gen` is
    fetched only when named. Order kept, duplicates dropped."""
    from rag_eval_ml.pins import FETCH_ALL

    out: list[str] = []
    for name in what:
        for n in FETCH_ALL if name == "all" else (name,):
            if n not in out:
                out.append(n)
    return out


def cmd_fetch(args: argparse.Namespace) -> int:
    from rag_eval_ml.hub import fetch_repo
    from rag_eval_ml.pins import ALL_REPOS

    for name in fetch_names(args.what):
        path = fetch_repo(_cache(), ALL_REPOS[name])
        print(json.dumps({"event": "fetched", "what": name, "path": str(path)}))
    return 0


def cmd_ingest(args: argparse.Namespace) -> int:
    from rag_eval_ml.config import Settings
    from rag_eval_ml.eval.report import ingest_report_md
    from rag_eval_ml.ingest import ingest, load_ci_fixture

    if args.subset == "ci":
        source = load_ci_fixture(Settings.from_env().fixtures_dir)
    else:
        from rag_eval_ml.dataset import load_hotpotqa_subset

        source = load_hotpotqa_subset(_cache(), args.subset)
    with_tokens = args.token_counts if args.token_counts is not None else args.subset != "ci"
    counter = None
    if with_tokens:
        from rag_eval_ml.tokens import TokenCounter

        counter = TokenCounter(_cache())
    if args.dry_run:
        report = ingest(None, source, args.subset, counter)
    else:
        import psycopg

        with psycopg.connect("", application_name="ml-ingest") as conn:
            report = ingest(conn, source, args.subset, counter)
    from rag_eval_ml.runinfo import cgroup_mem_peak_mb

    report["container_mem_peak_mb"] = cgroup_mem_peak_mb()
    summary = {k: v for k, v in report.items() if k != "differing_text_titles"}
    print(json.dumps({"event": "ingest_done", **summary}, sort_keys=True))
    if args.report_dir or os.environ.get("REPORT_DIR"):
        _write_report(args, f"{args.subset}/ingest.md", ingest_report_md(report))
    return 0


def cmd_embed(args: argparse.Namespace) -> int:
    from rag_eval_ml.embed import embed_corpus
    from rag_eval_ml.embedders.loader import load_embedder
    from rag_eval_ml.embedders.registry import get_spec

    spec = get_spec(args.embedder)
    embedder = load_embedder(_cache(), spec, _threads(args))
    with _connect(autocommit=False) as conn:
        corpus_id = _corpus_id(conn, args.subset)
        conn.commit()
        info = embed_corpus(
            conn,
            corpus_id,
            embedder,
            batch_size=args.batch_size,
            max_batch_tokens=args.max_batch_tokens,
            build_index=not args.no_index,
            m=args.m,
            ef_construction=args.ef_construction,
            maintenance_work_mem=args.maintenance_work_mem,
        )
    from rag_eval_ml.runinfo import cgroup_mem_peak_mb

    _print(
        {
            "event": "embed_done",
            "embedder": spec.id,
            "subset": args.subset,
            "container_mem_peak_mb": cgroup_mem_peak_mb(),
            **info,
        }
    )
    return 0


def cmd_index(args: argparse.Namespace) -> int:
    from rag_eval_ml.embed import build_hnsw
    from rag_eval_ml.embedders.registry import get_spec

    spec = get_spec(args.embedder)
    with _connect(autocommit=False) as conn:
        corpus_id = _corpus_id(conn, args.subset)
        row = conn.execute(
            "SELECT id FROM embedding_set WHERE corpus_id = %s AND embedder_id = %s",
            (corpus_id, spec.id),
        ).fetchone()
        conn.commit()
        if row is None:
            raise SystemExit("no embedding set: run embed first")
        params = build_hnsw(
            conn, row[0], spec.id, args.m, args.ef_construction, args.maintenance_work_mem
        )
    _print({"event": "index_built", "embedder": spec.id, **params})
    return 0


def cmd_eval_retrieval(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval.config import load_config
    from rag_eval_ml.eval.report import run_report
    from rag_eval_ml.eval.runner import max_metric_diff, run_retrieval_eval

    config = load_config(args.config)
    reranker = None
    threads = None
    if config.rerank is not None:
        from rag_eval_ml.rerank import load_reranker

        threads = _threads(args)
        reranker = load_reranker(_cache(), config.rerank.model, threads)
    with _connect(autocommit=True) as conn:
        outcome = run_retrieval_eval(
            conn, config, args.subset, threads, reranker, sample=args.sample or None
        )
    overall = outcome.metrics["overall"]
    repro = [
        {"run": p["id"], "max_abs_metric_diff": max_metric_diff(outcome.metrics, p["metrics"])}
        for p in outcome.same_key_runs
    ]
    _print(
        {
            "event": "eval_done",
            "run_id": outcome.run_id,
            "config": config.name,
            "search_mode": config.search_mode,
            "subset": args.subset,
            "run_key": outcome.record["run_key"],
            "overall": {k: round(v, 4) for k, v in overall.items()},
            "ranx_check": outcome.metrics["ranx_check"],
            "same_run_key": repro,
            "rebuilt_index": outcome.rebuilt_index_runs,
        }
    )
    stem = args.config if "/" not in args.config else Path(args.config).stem
    _write_report(
        args, f"{outcome.subset}/runs/{stem}-{outcome.run_id[:8]}.md", run_report(outcome)
    )
    return 0


def cmd_eval_ann(args: argparse.Namespace) -> int:
    from rag_eval_ml.embedders.registry import get_spec
    from rag_eval_ml.eval.ann import ann_check
    from rag_eval_ml.eval.report import ann_report_md

    spec = get_spec(args.embedder)
    efs = [int(x) for x in args.ef.split(",")]
    ks = [int(x) for x in args.k.split(",")]
    with _connect(autocommit=True) as conn:
        result = ann_check(conn, spec, args.subset, efs, ks)
    _print(result)
    _write_report(args, f"{args.subset}/ann-{spec.alias}.md", ann_report_md(result))
    return 0


def cmd_eval_summary(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval.report import summary_md
    from rag_eval_ml.eval.runner import sample_label

    label = sample_label(args.subset, args.sample or None)
    with _connect(autocommit=True) as conn:
        text = summary_md(conn, label)
    _write_report(args, f"{label}/summary.md", text)
    return 0


def cmd_eval_gate(args: argparse.Namespace) -> int:
    """Exit 0: pass; 1: regression or stale baseline; 2: setup error (no model, no DB,
    unreadable or malformed baseline)."""
    import psycopg

    from rag_eval_ml.config import Settings
    from rag_eval_ml.embed import embed_corpus
    from rag_eval_ml.embedders.loader import load_embedder
    from rag_eval_ml.embedders.registry import BGE
    from rag_eval_ml.eval import gate
    from rag_eval_ml.eval.config import load_config
    from rag_eval_ml.eval.runner import run_retrieval_eval
    from rag_eval_ml.ingest import ingest, load_ci_fixture

    stems = gate.gate_configs(args.configs.split(",") if args.configs else None)
    configs = {stem: load_config(stem) for stem in stems}
    for stem, cfg in configs.items():
        if cfg.search_mode == "hnsw" or cfg.rerank is not None:
            print(f"gate config {stem} must use exact search and no reranker", file=sys.stderr)
            return 2
    baseline_path = Path(args.baseline)
    baseline = None
    if not args.write_baseline:  # fail fast, before minutes of ingest/embed/eval
        try:
            baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            print(f"cannot read baseline {baseline_path}: {type(exc).__name__}", file=sys.stderr)
            return 2
        shape = gate.validate_baseline(baseline)
        if shape:
            print(f"unusable baseline {baseline_path}: {'; '.join(shape)}", file=sys.stderr)
            return 2
    threads = _threads(args)
    try:
        with _connect(autocommit=False) as conn:
            report = ingest(conn, load_ci_fixture(Settings.from_env().fixtures_dir), "ci")
            corpus_id = _corpus_id(conn, "ci")
            conn.commit()
            embed_info = embed_corpus(conn, corpus_id, load_embedder(_cache(), BGE, threads))
        outcomes = {}
        with _connect(autocommit=True) as conn:
            for stem, cfg in configs.items():
                outcomes[stem] = run_retrieval_eval(conn, cfg, "ci", threads)
    except (OSError, psycopg.Error) as exc:
        # No model files, no database, a refused connection: setup, not a regression.
        print(f"gate setup failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2
    current = gate.make_baseline(outcomes)
    current["setup"] = {
        "ingest": report.get("skipped") or "loaded",
        "embed": embed_info.get("skipped") or "embedded",
        "threads": threads,
    }
    if args.write_baseline:
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        current.pop("setup")
        baseline_path.write_text(
            json.dumps(current, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n"
        )
        print(f"baseline written: {baseline_path}", file=sys.stderr)
        return 0
    result = gate.compare(baseline, current)
    _print(
        {
            "event": "gate_done",
            "passed": result["passed"],
            "regressions": result["regressions"],
            "improved": result["improved"],
            "problems": result["problems"],
            "runs": {stem: o.run_id for stem, o in outcomes.items()},
        }
    )
    name = args.report_name or "gate"
    if args.report_dir or os.environ.get("REPORT_DIR"):
        _write_report(args, f"ci/{name}.md", gate.report_md(result, current))
        _write_report(
            args,
            f"ci/{name}.json",
            json.dumps({"result": result, "current": current}, indent=2, sort_keys=True) + "\n",
        )
    else:
        print(gate.report_md(result, current))
    return 0 if result["passed"] else 1


def cmd_eval_compare_runs(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval.paired import CompareError, compare_md, compare_runs

    metrics = args.metrics.split(",") if args.metrics else None
    with _connect(autocommit=True) as conn:
        try:
            result = (
                compare_runs(conn, args.a, args.b, metrics)
                if metrics
                else compare_runs(conn, args.a, args.b)
            )
        except CompareError as exc:
            print(f"cannot compare: {exc}", file=sys.stderr)
            return 2
    name = args.report_name or f"compare-{args.a[:8]}-{args.b[:8]}"
    subset = result["a"]["subset"]
    if args.report_dir or os.environ.get("REPORT_DIR"):
        _write_report(args, f"{subset}/{name}.md", compare_md(result))
        _write_report(
            args, f"{subset}/{name}.json", json.dumps(result, indent=2, sort_keys=True) + "\n"
        )
    else:
        print(compare_md(result))
    return 0


DB_SIZES_SQL = """
SELECT c.relname, c.relkind, pg_relation_size(c.oid), pg_total_relation_size(c.oid)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'rag' AND c.relkind IN ('r', 'i')
ORDER BY pg_relation_size(c.oid) DESC
"""


def cmd_db_sizes(_: argparse.Namespace) -> int:
    import psycopg

    with psycopg.connect("", application_name="ml-cli") as conn:
        rows = conn.execute(DB_SIZES_SQL).fetchall()
    _print(
        [
            {
                "relation": r[0],
                "kind": "table" if r[1] == "r" else "index",
                "bytes": r[2],
                "total_bytes": r[3],
            }
            for r in rows
        ]
    )
    return 0


def cmd_compare_fts(args: argparse.Namespace) -> int:
    import psycopg

    from rag_eval_ml.config import Settings
    from rag_eval_ml.retrieval.compare import compare_and_or
    from rag_eval_ml.retrieval.corpus import resolve_corpus

    with psycopg.connect("", application_name="ml-compare") as conn:
        corpus = resolve_corpus(conn, args.subset or Settings.from_env().serve_subset)
        result = compare_and_or(conn, corpus.id, args.k)
        result["subset"] = corpus.subset
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


def _add_index_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--m", type=int, default=16)
    p.add_argument("--ef-construction", type=int, default=64)
    from rag_eval_ml.embed import ALLOWED_MAINTENANCE_WORK_MEM

    p.add_argument("--maintenance-work-mem", default="192MB", choices=ALLOWED_MAINTENANCE_WORK_MEM)


def build_parser() -> argparse.ArgumentParser:
    from rag_eval_ml.pins import ALL_REPOS

    p = argparse.ArgumentParser(prog="ml")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("serve", help="run the HTTP service").set_defaults(func=cmd_serve)

    fetch = sub.add_parser("fetch", help="download pinned files and verify sha256")
    fetch.add_argument("--what", nargs="+", choices=[*ALL_REPOS, "all"], default=["all"])
    fetch.set_defaults(func=cmd_fetch)

    ing = sub.add_parser("ingest", help="load a subset into Postgres")
    ing.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    ing.add_argument(
        "--token-counts",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="count tokens per chunk (default: on for dev2000/full, off for ci)",
    )
    ing.add_argument("--dry-run", action="store_true", help="report only, no database")
    ing.add_argument("--report-dir", default=None)
    ing.set_defaults(func=cmd_ingest)

    emb = sub.add_parser("embed", help="embed chunks and questions, then build HNSW")
    emb.add_argument("--embedder", required=True)
    emb.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    emb.add_argument("--batch-size", type=int, default=64)
    emb.add_argument(
        "--max-batch-tokens", type=int, default=8192, help="cap on batch size x longest text"
    )
    emb.add_argument("--threads", type=int, default=0)
    emb.add_argument("--no-index", action="store_true")
    _add_index_args(emb)
    emb.set_defaults(func=cmd_embed)

    idx = sub.add_parser("index", help="rebuild the HNSW index of an embedding set")
    idx.add_argument("--embedder", required=True)
    idx.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    _add_index_args(idx)
    idx.set_defaults(func=cmd_index)

    ev = sub.add_parser("eval", help="retrieval evaluation")
    evsub = ev.add_subparsers(dest="eval_command", required=True)
    evr = evsub.add_parser("retrieval", help="run one config on one subset")
    evr.add_argument("--config", required=True, help="name in eval/configs or a JSON path")
    evr.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evr.add_argument("--report-dir", default=None)
    evr.add_argument("--threads", type=int, default=0, help="reranker threads (rerank configs)")
    evr.add_argument(
        "--sample",
        type=int,
        default=0,
        help="evaluate a fixed stratified sample of N questions (stored as subset S/sampleN)",
    )
    evr.set_defaults(func=cmd_eval_retrieval)
    eva = evsub.add_parser("ann", help="HNSW vs exact overlap per ef_search")
    eva.add_argument("--embedder", required=True)
    eva.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    eva.add_argument("--ef", default="40,100,200")
    eva.add_argument("--k", default="10,20")
    eva.add_argument("--report-dir", default=None)
    eva.set_defaults(func=cmd_eval_ann)
    evs = evsub.add_parser("summary", help="latest complete run per config")
    evs.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evs.add_argument("--sample", type=int, default=0, help="runs made with --sample N")
    evs.add_argument("--report-dir", default=None)
    evs.set_defaults(func=cmd_eval_summary)

    evc = evsub.add_parser("compare-runs", help="paired per-question comparison, sign test")
    evc.add_argument("--a", required=True, help="run id of the reference (A)")
    evc.add_argument("--b", required=True, help="run id compared with it (B)")
    evc.add_argument("--metrics", default=None, help="comma-separated, default: the usual set")
    evc.add_argument("--report-dir", default=None)
    evc.add_argument("--report-name", default=None)
    evc.set_defaults(func=cmd_eval_compare_runs)

    evg = evsub.add_parser("gate", help="ci regression gate against a baseline")
    evg.add_argument("--baseline", required=True, help="eval/baselines/ci.json")
    evg.add_argument("--configs", default=None, help="comma-separated config names")
    evg.add_argument("--threads", type=int, default=0, help="ONNX threads for the ci embed")
    evg.add_argument("--write-baseline", action="store_true", help="write, do not compare")
    evg.add_argument("--report-dir", default=None)
    evg.add_argument("--report-name", default=None, help="report file stem (default: gate)")
    evg.set_defaults(func=cmd_eval_gate)

    sub.add_parser("db-sizes", help="table and index sizes").set_defaults(func=cmd_db_sizes)

    cmp_ = sub.add_parser("compare-fts", help="compare AND vs OR FTS queries")
    cmp_.add_argument("--k", type=int, default=10)
    cmp_.add_argument(
        "--subset", choices=sorted(SUBSET_SIZES), default=None, help="default: SERVE_SUBSET"
    )
    cmp_.set_defaults(func=cmd_compare_fts)
    return p


def main(argv: list[str] | None = None) -> int:
    _setup_logging()
    args = build_parser().parse_args(argv)
    return int(args.func(args))
