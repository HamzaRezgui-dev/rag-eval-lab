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
eval generation --subset dev2000 --config dense --k 3 [--sample N] [--phase generate|score|all]
                                       gen200 answers through the api's /internal/answer
                                       (API_URL, INTERNAL_TOKEN), then EM/F1/HHEM/citations,
                                       one stored generation run + reports (ops)
eval gen200-ids --subset dev2000       print the gen200 question ids (eval/samples/gen200.txt)
eval gen-summary --subset dev2000      summary.md over the gen200 run reports
eval relevance --subset dev2000 --configs fts,dense,hybrid
                                       top-1 score distribution through ml-serve (ML_URL):
                                       gen200 vs other questions vs off-topic asks, and
                                       the relevance-gate threshold per config
eval gate --baseline eval/baselines/ci.json [--write-baseline]
                                       ci regression gate: ingest + embed the ci fixture,
                                       run fts, dense:bge and hybrid with exact search,
                                       compare with the baseline (exit 1 on regression)
bundle export --subset S [--embedder bge] [--extra-subset T ...] --out PATH
                                       release bundle of corpus S (with its bge vectors),
                                       corpora T (no vectors) and their stored runs (ops,
                                       read-only; writes PATH and PATH.sha256)
bundle fetch URL SHA256 [--dest DIR]   download a bundle whose sha256 is committed in
                                       releases/*.sha256 (egress, no database)
bundle import PATH|URL SHA256 --by NAME [--no-activate]
                                       verify, load into a new schema rag_rN, check, then
                                       activate it (ops; ADR-022, threat model DB-4); never
                                       puts a replaced release back live (exit 3)
bundle activate SCHEMA --by NAME       point api_ro/ml_ro at rag_rN (or back at rag)
bundle rollback --to rag_rN --by NAME  go back to a release that was live before (no-op if
                                       it is active already)
bundle status                          releases and the runtime roles' search_path
db-sizes                               table and index sizes (pg_relation_size)
compare-fts --k 10                     AND vs OR FTS on the ingested questions (read-only)
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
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


def _samples_dir() -> Path:
    from rag_eval_ml.eval.config import configs_dir

    return configs_dir().parent / "samples"


def _gen_dir(args: argparse.Namespace) -> Path:
    target = args.report_dir or os.environ.get("REPORT_DIR")
    if not target:
        raise SystemExit("eval generation needs --report-dir or REPORT_DIR (raw answers go there)")
    return Path(target) / args.subset / "gen200"


def _gen_stem(args: argparse.Namespace) -> str:
    size = "" if args.sample in (0, 200) else f"-s{args.sample}"
    return f"{args.config}-k{args.k}{size}"


def cmd_eval_gen200_ids(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval import generation as gen

    with _connect(autocommit=True) as conn:
        _, questions = gen.load_corpus(conn, args.subset)
    for qid in gen.sample_ids(questions, gen.GEN200_SIZE, None):
        print(qid)
    return 0


def cmd_eval_generation(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval import generation as gen
    from rag_eval_ml.runinfo import code_version, db_versions, host_info

    n = args.sample or gen.GEN200_SIZE
    out_dir = _gen_dir(args)
    stem = _gen_stem(args)
    raw = out_dir / f"raw-{stem}.jsonl"
    with _connect(autocommit=True) as conn:
        corpus, questions = gen.load_corpus(conn, args.subset)
        ids = gen.sample_ids(questions, n, _samples_dir() / "gen200.txt")
        if args.phase in ("generate", "all"):
            client = gen.InternalAnswerClient(
                os.environ.get("API_URL", "http://api:3001"), os.environ.get("INTERNAL_TOKEN", "")
            )
            info = gen.generate(client, questions, ids, args.config, args.k, raw, args.limit)
            print(json.dumps({"event": "generated", "raw": str(raw), **info}), file=sys.stderr)
        if args.phase == "generate":
            return 0
        rows = [r for r in gen.read_raw(raw) if r["config"] == args.config and r["k"] == args.k]
        by_id = {r["question_id"]: r for r in rows}
        missing = [i for i in ids if i not in by_id]
        if missing:
            print(f"{len(missing)} of {len(ids)} questions have no raw answer yet", file=sys.stderr)
            return 2
        rows = [by_id[i] for i in ids]
        versions = gen.versioning(rows)
        chunk_ids = {int(c) for r in rows for c in (r["response"].get("passagesInPrompt") or [])}
        chunks = gen.load_chunks(conn, corpus[0], chunk_ids)
        scorer = None
        threads = _threads(args)
        if not args.no_hhem:
            from rag_eval_ml.hhem import HhemScorer

            scorer = HhemScorer(_cache(), threads=threads)
        t0 = time.perf_counter()
        per_q, metrics = gen.score_rows(rows, questions, chunks, scorer)
        metrics["scoring_s"] = round(time.perf_counter() - t0, 1)
        from rag_eval_ml.pins import GEN_GGUF_FILE, GRANITE_GEN_GGUF

        cfg = gen.run_config(
            args.config,
            args.k,
            f"gen200{'' if n == 200 else f'/s{n}'}",
            ids,
            versions["generation"],
        )
        model_revisions = {
            "dataset": {"hotpotqa": corpus[4]},
            "generator": {
                "hf_repo": GRANITE_GEN_GGUF.repo,
                "hf_revision": GRANITE_GEN_GGUF.revision,
                "artifact": GEN_GGUF_FILE,
                "artifact_sha256": GRANITE_GEN_GGUF.file(GEN_GGUF_FILE).sha256,
                "llama_build": versions["llamaBuild"],
                "llm_image": args.llm_image,
                "llm_flags": "docker-compose.yml service llm at code_version (ADR-040)",
            },
            "api": {"image": args.api_image, "prompt_version": versions["promptVersion"]},
            "hhem": scorer.revision_info if scorer else None,
        }
        if cfg["retrieval"].get("embedder"):
            from rag_eval_ml.embedders.registry import get_spec

            model_revisions[get_spec(cfg["retrieval"]["embedder"]).id] = get_spec(
                cfg["retrieval"]["embedder"]
            ).revision_info()
        host = {**host_info(threads), **db_versions(conn), "llm_cpuset": args.llm_cpuset}
        code = code_version()
        label = f"{args.subset}/gen200" + ("" if n == 200 else f"-s{n}")
        run_id = gen.store_run(
            conn, corpus, label, cfg, per_q, metrics, model_revisions, host, code, args.notes
        )
    report = {
        "run_id": run_id,
        "config_name": f"gen-{args.config}-k{args.k}",
        "subset": label,
        "code_version": code,
        "config": cfg,
        "model_revisions": model_revisions,
        "host": host,
        "metrics": metrics,
        "questions": [
            {
                "question_id": it["q"].external_id,
                "type": it["q"].qtype,
                "status": it["status"],
                "gold_answer": it["q"].answer,
                "answer": it["answer"],
                "em": it["judged"].em,
                "f1": None if it["judged"].f1 is None else round(it["judged"].f1, 6),
                "hhem": it["hhem"],
                "hhem_all": it["hhem_all"],
                "cited": it["cited"],
                "in_prompt": it["in_prompt"],
                "gold": list(it["q"].gold),
                "top1_score": it["scores"][0] if it["scores"] else None,
            }
            for it in per_q
        ],
    }
    _write_report(
        args, f"{args.subset}/gen200/gen-{stem}.json", json.dumps(report, indent=1) + "\n"
    )
    _print({"event": "gen_eval_done", "run_id": run_id, "overall": metrics["overall"]})
    return 0


def cmd_eval_gen_summary(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval.genreport import summary_md

    reports = sorted(_gen_dir(args).glob("gen-*.json"))
    if not reports:
        print("no gen-*.json reports", file=sys.stderr)
        return 2
    runs = [json.loads(p.read_text(encoding="utf-8")) for p in reports]
    _write_report(args, f"{args.subset}/gen200/summary.md", summary_md(runs))
    return 0


def cmd_eval_relevance(args: argparse.Namespace) -> int:
    from rag_eval_ml.eval import generation as gen
    from rag_eval_ml.eval import relevance as rel

    offtopic = gen.read_sample_file(_samples_dir() / "offtopic.txt")
    with _connect(autocommit=True) as conn:
        _, questions = gen.load_corpus(conn, args.subset)
    gen_ids = gen.sample_ids(questions, gen.GEN200_SIZE, _samples_dir() / "gen200.txt")
    gen_set = set(gen_ids)
    others = sorted(i for i in questions if i not in gen_set)
    client = rel.RetrieveClient(os.environ.get("ML_URL", "http://ml:8000"))
    out: dict[str, Any] = {
        "subset": args.subset,
        "k": args.k,
        "rule": "threshold = gen200 minimum rounded down to 2 significant digits, strictly "
        f"below it, minus {rel.SLACK_STEPS} step(s) of the 2nd significant digit as slack "
        "(ADR-044 amendment); gated = top-1 score < threshold "
        "(apps/api/src/ask/answer.service.ts)",
        "slack_steps": rel.SLACK_STEPS,
        "offtopic_file": "eval/samples/offtopic.txt",
        "configs": {},
    }
    for config in args.configs.split(","):
        t0 = time.perf_counter()
        g = [client.top1(questions[i].text, config, args.k) for i in gen_ids]
        o = [client.top1(questions[i].text, config, args.k) for i in others]
        off = [client.top1(t, config, args.k) for t in offtopic]
        result = rel.calibrate(g, o, off)
        result["offtopic_scores"] = [
            {"ask": t, "top1": None if v is None else round(v, 6)}
            for t, v in zip(offtopic, off, strict=True)
        ]
        result["elapsed_s"] = round(time.perf_counter() - t0, 1)
        out["configs"][config] = result
        print(
            json.dumps(
                {
                    "event": "relevance",
                    "config": config,
                    **{
                        k: v
                        for k, v in result.items()
                        if k not in ("distribution", "offtopic_scores")
                    },
                }
            ),
            file=sys.stderr,
        )
    _write_report(
        args, f"{args.subset}/gen200/relevance-gate.json", json.dumps(out, indent=1) + "\n"
    )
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


def _bundle_call(fn) -> int:
    """Run a bundle command; every failure ends in one JSON line on stderr and its own exit
    code (docs/deploy.md): 1 = verification failed, including rows the database rejects;
    2 = bundle refused; 3 = release state does not allow it; 4 = file, network or database
    problem, nothing was judged; 5 = export refused; 70 = a bug (traceback above the line)."""
    import http.client
    import traceback

    import psycopg

    from rag_eval_ml.bundle.archive import BundleRefused
    from rag_eval_ml.bundle.export import ExportError
    from rag_eval_ml.bundle.release import ReleaseError
    from rag_eval_ml.bundle.verify import VerificationError

    def fail(code: int, error: str, exc: Exception, key: str = "error") -> int:
        message = str(exc) or type(exc).__name__
        print(json.dumps({key: error, "message": message}), file=sys.stderr)
        return code

    try:
        _print(fn())
        return 0
    except BundleRefused as exc:
        return fail(2, exc.reason, exc, key="refused")
    except ReleaseError as exc:
        return fail(3, "release", exc)
    except VerificationError as exc:
        return fail(1, "verification", exc)
    except ExportError as exc:
        return fail(5, "export", exc)
    except psycopg.errors.InvalidParameterValue as exc:
        # Raised by our release functions (a DataError, but not about loaded rows).
        return fail(4, "database", exc)
    except (psycopg.IntegrityError, psycopg.DataError) as exc:
        return fail(1, "verification", exc)
    except psycopg.Error as exc:
        return fail(4, "database", exc)
    except (OSError, http.client.HTTPException) as exc:
        return fail(4, "io", exc)
    except Exception as exc:  # noqa: BLE001 (exit 1 must only mean "verification failed")
        traceback.print_exc()
        return fail(70, "internal", exc)


def cmd_bundle_export(args: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.export import export_bundle
    from rag_eval_ml.embedders.registry import get_spec

    def run():
        with _connect(autocommit=False) as conn:
            return export_bundle(
                conn,
                Path(args.out),
                args.subset,
                get_spec(args.embedder).id,
                extra_subsets=args.extra_subset or [],
                parity_run=args.parity_run,
            )

    return _bundle_call(run)


def cmd_bundle_fetch(args: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.fetch import fetch_bundle

    return _bundle_call(
        lambda: fetch_bundle(args.url, args.sha256, Path(args.dest) if args.dest else None)
    )


def cmd_bundle_import(args: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.fetch import fetch_bundle
    from rag_eval_ml.bundle.release import import_bundle

    def run():
        source = args.source
        if source.startswith("https://"):
            dest = Path(args.work_dir) if args.work_dir else None
            source = str(fetch_bundle(source, args.sha256, dest)["path"])
        with _connect(autocommit=False) as conn:
            return import_bundle(
                conn, Path(source), args.sha256, args.by, activate=not args.no_activate
            )

    return _bundle_call(run)


def cmd_bundle_activate(args: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.release import activate

    def run():
        with _connect(autocommit=False) as conn:
            return activate(conn, args.schema, args.by)

    return _bundle_call(run)


def cmd_bundle_rollback(args: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.release import rollback

    def run():
        with _connect(autocommit=False) as conn:
            return rollback(conn, args.by, args.to)

    return _bundle_call(run)


def cmd_bundle_status(_: argparse.Namespace) -> int:
    from rag_eval_ml.bundle.release import status

    def run():
        with _connect(autocommit=False) as conn:
            return status(conn)

    return _bundle_call(run)


def _add_bundle_parser(sub) -> None:
    b = sub.add_parser("bundle", help="release bundles (ADR-022)")
    bsub = b.add_subparsers(dest="bundle_command", required=True)
    exp = bsub.add_parser("export", help="write a release bundle (dev machine, ops, read-only)")
    exp.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES), help="served")
    exp.add_argument("--embedder", default="bge", help="the one embedder whose vectors ship")
    exp.add_argument(
        "--extra-subset",
        action="append",
        choices=sorted(SUBSET_SIZES),
        help="also ship this corpus and its runs, without vectors (repeatable)",
    )
    exp.add_argument("--parity-run", default=None, help="run id of the ANN parity reference")
    exp.add_argument("--out", required=True, help="bundle file to write (never overwritten)")
    exp.set_defaults(func=cmd_bundle_export)
    fet = bsub.add_parser("fetch", help="download a committed bundle (egress, no database)")
    fet.add_argument("url")
    fet.add_argument("sha256")
    fet.add_argument("--dest", default=None, help="default $BUNDLE_DIR or /bundles")
    fet.set_defaults(func=cmd_bundle_fetch)
    imp = bsub.add_parser("import", help="verify and load a bundle into rag_rN, then activate")
    imp.add_argument("source", help="bundle path (or https URL where egress exists)")
    imp.add_argument("sha256", help="must be listed in releases/*.sha256")
    imp.add_argument("--by", required=True, help="who runs it (recorded in public.release)")
    imp.add_argument("--no-activate", action="store_true", help="import and verify only")
    imp.add_argument(
        "--work-dir", default=None, help="download directory for a URL (default $BUNDLE_DIR)"
    )
    imp.set_defaults(func=cmd_bundle_import)
    act = bsub.add_parser("activate", help="switch api_ro/ml_ro to a release schema")
    act.add_argument("schema", help="rag_rN, or rag (the template: dev/CI data, empty in prod)")
    act.add_argument("--by", required=True)
    act.set_defaults(func=cmd_bundle_activate)
    rb = bsub.add_parser("rollback", help="go back to a release that was live before")
    rb.add_argument(
        "--to", required=True, metavar="rag_rN", help="target (`bundle status`); no-op if active"
    )
    rb.add_argument("--by", required=True)
    rb.set_defaults(func=cmd_bundle_rollback)
    bsub.add_parser("status", help="releases and search_path").set_defaults(func=cmd_bundle_status)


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

    evgen = evsub.add_parser("generation", help="gen200 answers via /internal/answer, scored")
    evgen.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evgen.add_argument("--config", default="dense", choices=["fts", "dense", "hybrid"])
    evgen.add_argument("--k", type=int, default=3, choices=[1, 2, 3, 4, 5], help="k_gen")
    evgen.add_argument(
        "--sample", type=int, default=0, help="first N of gen200 (stratified); default 200"
    )
    evgen.add_argument("--phase", default="all", choices=["generate", "score", "all"])
    evgen.add_argument("--limit", type=int, default=None, help="ask at most N new questions")
    evgen.add_argument("--no-hhem", action="store_true", help="score without HHEM")
    evgen.add_argument("--threads", type=int, default=0, help="HHEM torch threads")
    evgen.add_argument("--llm-image", default=None, help="llm image id, recorded in the run")
    evgen.add_argument("--api-image", default=None, help="api image id, recorded in the run")
    evgen.add_argument("--llm-cpuset", default=None, help="llm cpuset, recorded in the run")
    evgen.add_argument("--notes", default=None)
    evgen.add_argument("--report-dir", default=None)
    evgen.set_defaults(func=cmd_eval_generation)
    evids = evsub.add_parser("gen200-ids", help="print the gen200 question ids")
    evids.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evids.set_defaults(func=cmd_eval_gen200_ids)
    evgs = evsub.add_parser("gen-summary", help="summary.md over the gen200 run reports")
    evgs.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evgs.add_argument("--report-dir", default=None)
    evgs.set_defaults(func=cmd_eval_gen_summary)
    evrel = evsub.add_parser("relevance", help="relevance-gate score distribution")
    evrel.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    evrel.add_argument("--configs", default="fts,dense,hybrid")
    evrel.add_argument("--k", type=int, default=3, help="the api's default k_gen")
    evrel.add_argument("--report-dir", default=None)
    evrel.set_defaults(func=cmd_eval_relevance)

    evg = evsub.add_parser("gate", help="ci regression gate against a baseline")
    evg.add_argument("--baseline", required=True, help="eval/baselines/ci.json")
    evg.add_argument("--configs", default=None, help="comma-separated config names")
    evg.add_argument("--threads", type=int, default=0, help="ONNX threads for the ci embed")
    evg.add_argument("--write-baseline", action="store_true", help="write, do not compare")
    evg.add_argument("--report-dir", default=None)
    evg.add_argument("--report-name", default=None, help="report file stem (default: gate)")
    evg.set_defaults(func=cmd_eval_gate)

    _add_bundle_parser(sub)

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
