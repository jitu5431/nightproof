"""Intentionally incomplete baseline: the minimum-age boundary is not tested."""

from eligibility import is_eligible


def test_age_15_is_not_eligible():
    assert is_eligible(15) is False


def test_age_20_is_eligible():
    assert is_eligible(20) is True
