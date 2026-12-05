"""corpus_hash, chunk uid and the token-length report (no database, no tokenizer files)."""

import copy

import pytest

from rag_eval_ml.adapters.hotpotqa import HotpotQAAdapter
from rag_eval_ml.ingest import Source, chunk_uid, compute_corpus_hash, ingest, load_ci_fixture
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


# --- corpus_hash sensitivity and stability (M2 test hardening) ---------------------------


def _first_gold_record(recs):
    """Index of a record whose two supporting titles are different context paragraphs."""
    for i, r in enumerate(recs):
        if len(set(r["supporting_facts"]["title"])) == 2:
            return i
    raise AssertionError("fixture has no two-paragraph question")


@pytest.mark.parametrize(
    "edit",
    [
        "answer",
        "qtype",
        "level",
        "gold_moves_to_another_paragraph",
        "title",
        "extra_supporting_sentence",
        "drop_one_supporting_fact",
    ],
)
def test_corpus_hash_changes_when_any_label_changes(fixtures_dir, edit):
    """A changed question or gold label must change the hash, or a re-ingest would be
    skipped and the stored runs would silently describe the old labels."""
    recs = load_ci_fixture(fixtures_dir).records
    i = _first_gold_record(recs)
    changed = copy.deepcopy(recs)
    r = changed[i]
    sf = r["supporting_facts"]
    if edit == "answer":
        r["answer"] += " (corrected)"
    elif edit == "qtype":
        r["type"] = "comparison" if r["type"] == "bridge" else "bridge"
    elif edit == "level":
        r["level"] = "hard" if r["level"] != "hard" else "easy"
    elif edit == "gold_moves_to_another_paragraph":
        other = next(t for t in r["context"]["title"] if t not in sf["title"])
        sf["title"] = [other if t == sf["title"][0] else t for t in sf["title"]]
        sf["sent_id"] = [0] * len(sf["sent_id"])
    elif edit == "title":
        old = r["context"]["title"][0]
        r["context"]["title"][0] = old + " (disambiguation)"
        sf["title"] = [t + " (disambiguation)" if t == old else t for t in sf["title"]]
    elif edit == "extra_supporting_sentence":
        t = sf["title"][0]
        n = len(r["context"]["sentences"][r["context"]["title"].index(t)])
        used = {x for tt, x in zip(sf["title"], sf["sent_id"], strict=True) if tt == t}
        new = next(s for s in range(n) if s not in used)
        sf["title"].append(t)
        sf["sent_id"].append(new)
    elif edit == "drop_one_supporting_fact":
        sf["title"].pop()
        sf["sent_id"].pop()
    assert _hash(changed) != _hash(recs)


def test_corpus_hash_ignores_the_order_of_supporting_facts_and_context(fixtures_dir):
    recs = load_ci_fixture(fixtures_dir).records
    shuffled = copy.deepcopy(recs)
    for r in shuffled:
        sf = r["supporting_facts"]
        pairs = list(zip(sf["title"], sf["sent_id"], strict=True))[::-1]
        sf["title"] = [t for t, _ in pairs]
        sf["sent_id"] = [s for _, s in pairs]
        ctx = list(zip(r["context"]["title"], r["context"]["sentences"], strict=True))[::-1]
        r["context"]["title"] = [t for t, _ in ctx]
        r["context"]["sentences"] = [s for _, s in ctx]
    assert _hash(shuffled) == _hash(recs)


def test_corpus_hash_ignores_a_repeated_supporting_fact(fixtures_dir):
    """Duplicate (title, sent_id) pairs are deduplicated by the adapter, so the gold
    labels and the hash are unchanged."""
    recs = load_ci_fixture(fixtures_dir).records
    dup = copy.deepcopy(recs)
    sf = dup[0]["supporting_facts"]
    sf["title"].append(sf["title"][0])
    sf["sent_id"].append(sf["sent_id"][0])
    assert _hash(dup) == _hash(recs)


def _with_invalid_sentence_ids(recs, both: bool):
    """Replace one (both=False) or every (both=True) sentence id of the first supporting
    paragraph of question 0 with an out-of-range id."""
    out = copy.deepcopy(recs)
    sf = out[0]["supporting_facts"]
    first = sf["title"][0]
    idx = [j for j, t in enumerate(sf["title"]) if t == first]
    for j in idx if both else idx[:1]:
        sf["sent_id"][j] = 999
    if not both and len(idx) == 1:  # keep one valid id for that paragraph
        sf["title"].append(first)
        sf["sent_id"].append(0)
    return out


def test_an_invalid_sentence_id_next_to_a_valid_one_keeps_the_paragraph_as_gold(fixtures_dir):
    """The shape seen in the real data (full: 1 invalid id, still 14,810 gold links)."""
    source = load_ci_fixture(fixtures_dir)
    recs = _with_invalid_sentence_ids(source.records, both=False)
    report = ingest(None, Source(recs, source.dataset_revision), "ci")
    assert report["gold_invalid_sent_id"] == 1
    assert report["n_gold_links"] == 200
    q = next(q for q in HotpotQAAdapter(recs).questions() if q.external_id == recs[0]["id"])
    assert all(999 not in g.sent_ids for g in q.gold) and len(q.gold) == 2


def test_a_paragraph_with_only_invalid_sentence_ids_loses_its_gold_label(fixtures_dir):
    source = load_ci_fixture(fixtures_dir)
    recs = _with_invalid_sentence_ids(source.records, both=True)
    report = ingest(None, Source(recs, source.dataset_revision), "ci")
    assert report["gold_invalid_sent_id"] >= 1
    assert report["n_gold_links"] == 199  # the question now has a single gold paragraph
    assert report["corpus_hash"] != ingest(None, source, "ci")["corpus_hash"]
