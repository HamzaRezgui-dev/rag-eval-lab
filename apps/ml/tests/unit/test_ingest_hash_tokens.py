"""corpus_hash, chunk uid and the token-length report (no database, no tokenizer files)."""

import copy

from rag_eval_ml.adapters.hotpotqa import HotpotQAAdapter
from rag_eval_ml.ingest import chunk_uid, compute_corpus_hash, ingest, load_ci_fixture
from rag_eval_ml.tokens import TokenCounts, distribution, token_report


def _hash(records, revision="r", subset="ci"):
    ad = HotpotQAAdapter(records)
    return compute_corpus_hash("A/1", revision, subset, list(ad.documents()), list(ad.questions()))


def test_corpus_hash_is_independent_of_input_order(fixtures_dir):
    recs = load_ci_fixture(fixtures_dir).records
    assert _hash(recs) == _hash(list(reversed(recs)))


def test_corpus_hash_changes_with_questions_documents_revision_and_subset(fixtures_dir):
    recs = load_ci_fixture(fixtures_dir).records
    base = _hash(recs)
    q = copy.deepcopy(recs)
    q[0]["question"] += " (edited)"
    d = copy.deepcopy(recs)
    d[0]["context"]["sentences"][0][0] += " edited"
    g = copy.deepcopy(recs)
    g[0]["supporting_facts"]["sent_id"][0] += 1
    assert (
        len({base, _hash(q), _hash(d), _hash(g), _hash(recs, "r2"), _hash(recs, subset="x")}) == 6
    )


def test_chunk_uid_formula():
    assert chunk_uid("T", "h", 0) == chunk_uid("T", "h", 0)
    assert chunk_uid("T", "h", 0) != chunk_uid("T", "h", 1) != chunk_uid("U", "h", 1)
    assert len(chunk_uid("T", "h", 0)) == 64


def test_dry_run_reports_without_a_database(fixtures_dir):
    report = ingest(None, load_ci_fixture(fixtures_dir), "ci")
    assert report["dry_run"] is True
    assert report["n_questions"] == 100
    assert report["n_gold_links"] == 200
    assert report["tokens"] is None
    assert len(report["corpus_hash"]) == 64


def test_distribution_percentiles():
    d = distribution(list(range(1, 101)))
    assert (d["min"], d["p50"], d["p90"], d["p99"], d["max"]) == (1, 51, 90, 99, 100)
    assert d["mean"] == 50.5
    assert distribution([]) == {"n": 0}


def test_token_report_counts_truncations_and_prompt_cap():
    counts = TokenCounts(
        bge=[10, 600, 513, 512], granite=[10, 9000, 20, 30], gen=[300, 10, 256, 257]
    )
    r = token_report(counts)
    assert r["bge"]["truncated"] == 2
    assert r["granite"]["truncated"] == 1
    assert r["gen"]["over_passage_cap"] == 2
