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


# --- Determinism pins and edge cases (added by the M1 test pass) ----------------------


def test_hash_key_is_pinned():
    # Changing the key format (seed, separator, hash) silently changes every subset and
    # makes stored runs incomparable. This pin makes that change loud.
    assert hash_key("b0") == "ab9e825d5ec535f489fd32fd0501ec65a3ffea768c9939601919c3c03e77b8fe"


def test_subset_selection_is_pinned():
    assert select_subset(make(8, 4), 6) == ["b5", "b4", "c3", "c0", "b2", "b0"]


def test_quotas_always_sum_to_n_and_never_exceed_counts():
    rng = random.Random(1234)
    for _ in range(300):
        counts = {f"t{i}": rng.randint(1, 50) for i in range(rng.randint(1, 4))}
        n = rng.randint(0, sum(counts.values()))
        q = stratified_quotas(counts, n)
        assert sum(q.values()) == n
        assert all(0 <= q[t] <= counts[t] for t in counts)


def test_subset_of_size_n_has_exactly_n_ids():
    qs = make(37, 11)
    for n in (0, 1, 7, 47):
        assert len(select_subset(qs, n)) == n


def test_empty_input_gives_empty_subset():
    assert select_subset([], 10) == []
    assert select_subset([], None) == []


def test_reversed_input_gives_the_same_subset():
    qs = make(50, 50)
    assert select_subset(qs, 20) == select_subset(list(reversed(qs)), 20)
