import itertools

from rag_eval_ml.ingest import ingest, load_ci_fixture
from rag_eval_ml.retrieval.fts import fts_search, gold_for_question

from .conftest import connect

KNOWN_QID = "5adde3a45542997545bbbdc2"
KNOWN_QUESTION = "Are both Delmer Daves and Jean-Pierre Jeunet film directors?"


def test_ingest_loads_the_ci_fixture(ingest_report, ml_conn):
    assert ingest_report["n_questions"] == 100
    assert ingest_report["by_type"] == {"bridge": 80, "comparison": 20}
    assert ingest_report["gold_missing_title"] == 0
    counts = ml_conn.execute(
        "SELECT (SELECT count(*) FROM question), (SELECT count(*) FROM question_gold), "
        "(SELECT count(*) FROM chunk), (SELECT n_chunks FROM corpus WHERE subset = 'ci')"
    ).fetchone()
    assert counts[0] == 100
    assert counts[1] == 200  # exactly two gold paragraphs per HotpotQA question
    assert counts[2] == counts[3] == ingest_report["n_documents"]


def test_ingest_is_idempotent(ingest_report, fixtures_dir):
    with connect("ops", autocommit=False) as conn:
        again = ingest(conn, load_ci_fixture(fixtures_dir), "ci")
    with connect("ml_ro") as conn:
        n_corpus, n_chunks = conn.execute(
            "SELECT count(*), sum(n_chunks) FROM corpus WHERE subset = 'ci'"
        ).fetchone()
    assert n_corpus == 1
    assert n_chunks == again["n_chunks"] == ingest_report["n_chunks"]


def test_fts_returns_a_gold_paragraph_for_a_known_question(ml_conn, ci_id):
    gold = gold_for_question(ml_conn, KNOWN_QID, ci_id)
    assert len(gold) == 2
    hits = fts_search(ml_conn, KNOWN_QUESTION, k=10, corpus_id=ci_id)
    found = [h for h in hits if h.chunk_id in gold]
    assert [h.title for h in found] == ["Jean-Pierre Jeunet"]
    assert found[0].rank <= 2
    # Known lexical weakness (lessons.md): ts_rank_cd has no IDF, so paragraphs that
    # repeat the common word "film" outrank the short "Delmer Daves" paragraph.
    assert "Delmer Daves" not in {h.title for h in hits}


def test_fts_ranking_is_deterministic_with_id_tiebreak(ml_conn, ci_id):
    a = fts_search(ml_conn, "American film director", k=20, corpus_id=ci_id)
    b = fts_search(ml_conn, "American film director", k=20, corpus_id=ci_id)
    assert [h.chunk_id for h in a] == [h.chunk_id for h in b]
    for x, y in itertools.pairwise(a):
        assert (x.score > y.score) or (x.score == y.score and x.chunk_id < y.chunk_id)


def test_or_query_matches_more_than_and_query(ml_conn, ci_id):
    q = "Which American film director was born in San Francisco in 1904?"
    or_hits = fts_search(ml_conn, q, k=20, mode="or", corpus_id=ci_id)
    and_hits = fts_search(ml_conn, q, k=20, mode="and", corpus_id=ci_id)
    assert len(or_hits) == 20
    assert len(and_hits) < len(or_hits)


def test_or_tsquery_caps_lexemes(ml_conn):
    words = " ".join(f"word{i}x" for i in range(100))
    n = ml_conn.execute("SELECT numnode(or_tsquery(%s::text, 32))", (words,)).fetchone()[0]
    # 32 operands joined by 31 OR operators
    assert n == 63
