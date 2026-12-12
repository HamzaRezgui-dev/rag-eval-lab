"""gen200 summary: paired k_gen comparison on the shared questions, and the Markdown."""

from rag_eval_ml.eval import genreport


def _q(qid, em, f1, hhem, cited, in_prompt, gold=(1, 2)):
    return {
        "question_id": qid,
        "em": em,
        "f1": f1,
        "hhem": hhem,
        "cited": cited,
        "in_prompt": in_prompt,
        "gold": list(gold),
    }


def _run(k, questions, n=None):
    overall = {"n": n or len(questions), "em": 0.5, "f1": 0.5, "compliance_rate": 1.0}
    return {
        "run_id": f"run-k{k}",
        "config_name": f"gen-dense-k{k}",
        "subset": "dev2000/gen200",
        "code_version": "abc",
        "config": {"config": "dense", "k_gen": k, "generation": {"temperature": 0, "seed": 1}},
        "model_revisions": {
            "generator": {
                "hf_repo": "ibm-granite/granite-4.0-micro-GGUF",
                "hf_revision": "55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61",
                "artifact": "x.gguf",
                "artifact_sha256": "f" * 64,
                "llama_build": "b13119",
            },
            "api": {"prompt_version": "pv"},
        },
        "host": {"label": "dev machine", "cpu_model": "cpu", "llm_cpuset": "1-3"},
        "metrics": {
            "overall": overall,
            "statuses": {"answered": len(questions)},
            "timings_answered": {"ttftMs": {"p50": 4000, "p95": 7000, "mean": 1, "n": 1}},
            "wall_ms": {"p50": 6000, "p95": 9000, "mean": 1, "n": 1},
        },
        "questions": questions,
    }


def test_paired_uses_only_the_shared_questions_and_counts_better_worse():
    a = _run(
        3,
        [
            _q("q1", 1.0, 1.0, 0.9, [1], [1, 5, 6]),
            _q("q2", 0.0, 0.5, 0.2, [5], [1, 5, 6]),
            _q("q3", 0.0, 0.0, None, [], [5, 6, 7]),  # abstained: no hhem
            _q("q4", 1.0, 1.0, 0.8, [1, 2], [1, 2, 6]),  # not in B
        ],
    )
    b = _run(
        5,
        [
            _q("q1", 1.0, 1.0, 0.7, [1, 2], [1, 2, 5, 6, 7]),
            _q("q2", 1.0, 1.0, 0.6, [1], [1, 5, 6, 7, 8]),
            _q("q3", None, None, 0.5, [], [5, 6, 7, 8, 9]),  # invalid in B: em/f1 count 0
        ],
    )
    p = genreport.paired(a, b)
    assert p["n_common"] == 3
    em = p["metrics"]["em"]
    assert (em["n"], em["a"], em["b"], em["better"], em["worse"], em["ties"]) == (
        3,
        round(1 / 3, 6),
        round(2 / 3, 6),
        1,
        0,
        2,
    )
    assert em["sign_test_p"] == 1.0
    hhem = p["metrics"]["hhem"]
    assert (hhem["n"], hhem["better"], hhem["worse"]) == (2, 1, 1)  # q3 has no A score
    cr = p["metrics"]["citation_recall"]
    assert (cr["a"], cr["b"]) == (round(0.5 / 3, 6), 0.5)  # (0.5+0+0)/3, (1+0.5+0)/3
    gp = p["metrics"]["gold_in_prompt"]
    assert (gp["a"], gp["b"]) == (round(1 / 3, 6), 0.5)  # (0.5+0.5+0)/3, (1+0.5+0)/3


def test_summary_md_lists_every_run_and_the_paired_section():
    a = _run(3, [_q("q1", 1.0, 1.0, 0.9, [1], [1, 5, 6])])
    b = _run(5, [_q("q1", 0.0, 0.0, 0.1, [5], [1, 5, 6, 7, 8])])
    md = genreport.summary_md([b, a])
    assert md.index("gen-dense-k3 (dev2000/gen200) |") < md.index("gen-dense-k5 (dev2000/gen200) |")
    assert "## dense: k_gen 3 vs k_gen 5 on the same 1 questions" in md
    assert "| em | 1 | 1.000 | 0.000 | 0 | 1 | 0 | 1 |" in md
    assert "| 4000 / 7000 |" in md and "b13119" in md
