import random

from rag_eval_ml.subsets import QuestionRef, hash_key, select_subset, stratified_quotas


def make(n_bridge: int, n_comp: int) -> list[QuestionRef]:
    return [QuestionRef(f"b{i}", "bridge") for i in range(n_bridge)] + [
        QuestionRef(f"c{i}", "comparison") for i in range(n_comp)
    ]


def test_same_subset_whatever_the_input_order():
    qs = make(400, 100)
    shuffled = qs[:]
    random.Random(7).shuffle(shuffled)
    assert select_subset(qs, 50) == select_subset(shuffled, 50)


def test_subset_is_stratified_by_type():
    qs = make(400, 100)
    ids = select_subset(qs, 50)
    assert len(ids) == 50
    assert sum(i.startswith("b") for i in ids) == 40
    assert sum(i.startswith("c") for i in ids) == 10


def test_subset_returned_in_hash_order_and_takes_lowest_hashes_per_type():
    qs = make(30, 10)
    ids = select_subset(qs, 8)
    assert ids == sorted(ids, key=hash_key)
    bridges = sorted((q.id for q in qs if q.type == "bridge"), key=hash_key)
    assert [i for i in ids if i.startswith("b")] == bridges[: len([i for i in ids if i[0] == "b"])]


def test_seed_changes_the_subset():
    qs = make(100, 100)
    assert select_subset(qs, 10, seed="a") != select_subset(qs, 10, seed="b")


def test_n_none_or_larger_than_input_returns_everything():
    qs = make(3, 2)
    assert len(select_subset(qs, None)) == 5
    assert len(select_subset(qs, 99)) == 5


def test_duplicate_ids_are_counted_once():
    qs = [QuestionRef("x", "bridge"), QuestionRef("x", "bridge"), QuestionRef("y", "comparison")]
    assert sorted(select_subset(qs, None)) == ["x", "y"]


def test_quotas_sum_to_n_with_largest_remainder():
    q = stratified_quotas({"bridge": 5918, "comparison": 1487}, 100)
    assert q == {"bridge": 80, "comparison": 20}
    q = stratified_quotas({"a": 1, "b": 1, "c": 1}, 2)
    assert sum(q.values()) == 2 and q == {"a": 1, "b": 1, "c": 0}
