import pytest

from rag_eval_ml.text import QueryTooLongError, normalize_query


def test_control_characters_and_nul_are_removed():
    assert normalize_query("a\x00b\x07c\x1b[0m") == "abc[0m"


def test_whitespace_is_collapsed_and_trimmed():
    assert normalize_query("  who\twas\n\r the   first? ") == "who was the first?"


def test_nfkc_normalization():
    assert normalize_query("\ufb01rst \uff28\uff4f\uff54") == "first Hot"


def test_char_cap():
    normalize_query("a" * 300)
    with pytest.raises(QueryTooLongError):
        normalize_query("a" * 301)


def test_utf8_byte_cap_catches_short_but_heavy_strings():
    with pytest.raises(QueryTooLongError):
        normalize_query("😀" * 200)  # 200 chars, 800 bytes


def test_lone_surrogates_are_removed():
    assert normalize_query("a\ud800b") == "ab"
