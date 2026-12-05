import json

import pytest

from rag_eval_ml.adapters.hotpotqa import HotpotQAAdapter, wikipedia_url
from rag_eval_ml.ingest import load_ci_fixture, select_records


def rec(qid, qtype, context, supporting):
    return {
        "id": qid,
        "question": f"question {qid}?",
        "answer": "x",
        "type": qtype,
        "level": "hard",
        "context": {"title": [t for t, _ in context], "sentences": [s for _, s in context]},
        "supporting_facts": {
            "title": [t for t, _ in supporting],
            "sent_id": [i for _, i in supporting],
        },
    }


A = ("Alpha", ["Alpha is a letter.", " It comes first."])
B = ("Beta", ["Beta is second."])
B_OTHER = ("Beta", ["Beta is a different paragraph."])
C = ("Gamma", ["Gamma is third."])


def test_shared_paragraphs_are_deduplicated():
    ad = HotpotQAAdapter(
        [
            rec("q1", "bridge", [A, B], [("Alpha", 0), ("Beta", 0)]),
            rec("q2", "comparison", [A, C], [("Alpha", 1), ("Gamma", 0)]),
        ]
    )
    docs = list(ad.documents())
    assert sorted(d.title for d in docs) == ["Alpha", "Beta", "Gamma"]
    assert ad.report.n_paragraphs_seen == 4
    assert ad.report.n_duplicates_merged == 1
    assert ad.report.n_documents == 3


def test_whitespace_only_differences_dedup_but_text_differences_do_not():
    a_spaced = ("Alpha", ["Alpha is a letter.  ", " It comes first."])
    ad = HotpotQAAdapter(
        [
            rec("q1", "bridge", [A, B], [("Alpha", 0), ("Beta", 0)]),
            rec("q2", "bridge", [a_spaced, B_OTHER], [("Alpha", 0), ("Beta", 0)]),
        ]
    )
    titles = sorted(d.title for d in ad.documents())
    assert titles == ["Alpha", "Beta", "Beta"]
    assert ad.report.titles_with_differing_text == 1


def test_gold_maps_to_the_questions_own_paragraph_version():
    ad = HotpotQAAdapter(
        [
            rec("q1", "bridge", [A, B], [("Beta", 0), ("Alpha", 1), ("Alpha", 0)]),
            rec("q2", "bridge", [C, B_OTHER], [("Beta", 0), ("Gamma", 0)]),
        ]
    )
    docs = {d.external_ref: d for d in ad.documents()}
    q1, q2 = list(ad.questions())
    g1 = {docs[g.document_ref].text: g.sent_ids for g in q1.gold}
    assert g1 == {"Beta is second.": (0,), "Alpha is a letter. It comes first.": (0, 1)}
    g2 = {docs[g.document_ref].text for g in q2.gold}
    assert "Beta is a different paragraph." in g2


def test_missing_gold_title_and_bad_sentence_ids_are_counted_not_fatal():
    ad = HotpotQAAdapter([rec("q1", "bridge", [A, B], [("Nope", 0), ("Beta", 5), ("Alpha", 0)])])
    (q,) = list(ad.questions())
    assert len(q.gold) == 1
    assert ad.report.gold_missing_title == 1
    assert ad.report.gold_invalid_sent_id == 1


def test_unknown_question_type_is_rejected():
    with pytest.raises(ValueError, match="unknown question type"):
        HotpotQAAdapter([rec("q1", "other", [A], [("Alpha", 0)])])


def test_one_title_prefixed_chunk_per_document():
    ad = HotpotQAAdapter([rec("q1", "bridge", [A], [("Alpha", 0)])])
    (doc,) = list(ad.documents())
    (chunk,) = ad.chunk(doc)
    assert chunk.title == "Alpha" and chunk.ordinal == 0
    assert chunk.sentences == ("Alpha is a letter.", " It comes first.")


def test_wikipedia_url_is_encoded():
    assert wikipedia_url("A/B (c)") == "https://en.wikipedia.org/wiki/A%2FB_%28c%29"


def test_ci_fixture_matches_its_manifest(fixtures_dir):
    manifest = json.loads((fixtures_dir / "ci" / "manifest.json").read_text())
    source = load_ci_fixture(fixtures_dir)
    assert len(source.records) == manifest["subset"]["size"] == 100
    assert source.dataset_revision == manifest["dataset"]["revision"]
    # The ci subset of the fixture is the whole fixture, in the same order.
    selected = select_records(source.records, "ci")
    assert [r["id"] for r in selected] == [r["id"] for r in source.records]
    ad = HotpotQAAdapter(selected)
    assert ad.report.by_type == manifest["subset"]["by_type"]
    assert ad.report.gold_missing_title == 0
    assert all(len(q.gold) == 2 for q in ad.questions())


# --- Dedup and gold-mapping edge cases (added by the M1 test pass) ---------------------


def test_same_text_under_different_titles_stays_two_documents():
    # The dedup key is (title, hash(text)); text alone must not merge distinct articles.
    same = ["Shared sentence."]
    ad = HotpotQAAdapter([rec("q1", "bridge", [("T1", same), ("T2", same)], [("T1", 0)])])
    assert sorted(d.title for d in ad.documents()) == ["T1", "T2"]
    assert ad.report.n_duplicates_merged == 0


def test_unicode_composed_and_decomposed_text_dedup_to_one_document():
    composed = ("Cafe", ["Café is a word."])
    decomposed = ("Cafe", ["Café is a word."])
    ad = HotpotQAAdapter(
        [
            rec("q1", "bridge", [composed], [("Cafe", 0)]),
            rec("q2", "bridge", [decomposed], [("Cafe", 0)]),
        ]
    )
    assert ad.report.n_documents == 1
    assert ad.report.n_duplicates_merged == 1
    q1, q2 = list(ad.questions())
    assert q1.gold[0].document_ref == q2.gold[0].document_ref


def test_title_repeated_inside_one_question_gold_uses_the_first_version():
    ad = HotpotQAAdapter([rec("q1", "bridge", [B, B_OTHER], [("Beta", 0)])])
    docs = {d.external_ref: d for d in ad.documents()}
    assert len(docs) == 2  # both versions are kept as documents
    (q,) = list(ad.questions())
    assert [docs[g.document_ref].text for g in q.gold] == ["Beta is second."]


def test_question_whose_gold_titles_are_all_missing_keeps_empty_gold():
    ad = HotpotQAAdapter([rec("q1", "comparison", [A], [("Nope", 0), ("Also nope", 1)])])
    (q,) = list(ad.questions())
    assert q.gold == ()
    assert ad.report.gold_missing_title == 2
    assert ad.report.n_questions == 1


def test_duplicate_and_unsorted_supporting_facts_are_deduplicated_and_sorted():
    a3 = ("Alpha", ["s0.", " s1.", " s2."])
    ad = HotpotQAAdapter([rec("q1", "bridge", [a3], [("Alpha", 2), ("Alpha", 0), ("Alpha", 2)])])
    (q,) = list(ad.questions())
    assert [g.sent_ids for g in q.gold] == [(0, 2)]


@pytest.mark.parametrize("sid", [-1, 2, 99])
def test_out_of_range_sentence_ids_are_counted_not_mapped(sid):
    ad = HotpotQAAdapter([rec("q1", "bridge", [A], [("Alpha", sid)])])
    (q,) = list(ad.questions())
    assert q.gold == ()
    assert ad.report.gold_invalid_sent_id == 1


def test_mismatched_context_titles_and_sentences_are_rejected():
    bad = rec("q1", "bridge", [A, B], [("Alpha", 0)])
    bad["context"]["sentences"].pop()
    with pytest.raises(ValueError):
        HotpotQAAdapter([bad])


def test_titles_with_differing_text_counts_titles_not_versions():
    b3 = ("Beta", ["Beta, third version."])
    ad = HotpotQAAdapter(
        [
            rec("q1", "bridge", [B], [("Beta", 0)]),
            rec("q2", "bridge", [B_OTHER], [("Beta", 0)]),
            rec("q3", "bridge", [b3, A], [("Beta", 0)]),
        ]
    )
    assert ad.report.n_documents == 4
    assert ad.report.titles_with_differing_text == 1


def test_question_fields_and_missing_level_are_carried_over():
    r = rec("q1", "comparison", [A], [("Alpha", 0)])
    r["level"] = None
    (q,) = list(HotpotQAAdapter([r]).questions())
    assert (q.external_id, q.text, q.answer, q.qtype, q.level) == (
        "q1",
        "question q1?",
        "x",
        "comparison",
        "",
    )
