"""Command line entry point: `python -m rag_eval_ml <command>`.

serve                     run ml-serve (FastAPI, one uvicorn worker)
ingest --subset ci        load the committed ci fixture (ops role)
compare-fts --k 10        AND vs OR FTS on the ingested questions (read-only)
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys

from rag_eval_ml.subsets import SUBSET_SIZES


def _setup_logging() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(message)s")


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


def cmd_ingest(args: argparse.Namespace) -> int:
    import psycopg

    from rag_eval_ml.config import Settings
    from rag_eval_ml.ingest import ingest, load_ci_fixture

    if args.subset != "ci":
        print(
            f"subset {args.subset!r} needs the dataset download, which arrives in M2; "
            "only 'ci' (committed fixture) is available.",
            file=sys.stderr,
        )
        return 2
    settings = Settings.from_env()
    source = load_ci_fixture(settings.fixtures_dir)
    with psycopg.connect("", application_name="ml-ingest") as conn:
        report = ingest(conn, source, args.subset)
    print(json.dumps({"event": "ingest_done", **report}, sort_keys=True))
    return 0


def cmd_compare_fts(args: argparse.Namespace) -> int:
    import psycopg

    from rag_eval_ml.retrieval.compare import compare_and_or

    with psycopg.connect("", application_name="ml-compare") as conn:
        result = compare_and_or(conn, args.k)
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="ml")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("serve", help="run the HTTP service").set_defaults(func=cmd_serve)
    ing = sub.add_parser("ingest", help="load a subset into Postgres")
    ing.add_argument("--subset", required=True, choices=sorted(SUBSET_SIZES))
    ing.set_defaults(func=cmd_ingest)
    cmp_ = sub.add_parser("compare-fts", help="compare AND vs OR FTS queries")
    cmp_.add_argument("--k", type=int, default=10)
    cmp_.set_defaults(func=cmd_compare_fts)
    return p


def main(argv: list[str] | None = None) -> int:
    _setup_logging()
    args = build_parser().parse_args(argv)
    return int(args.func(args))
