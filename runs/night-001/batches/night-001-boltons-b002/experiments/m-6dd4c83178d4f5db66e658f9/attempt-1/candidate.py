from boltons.statsutils import Stats
import pytest


def test_trim_relative_accepts_amount_in_range():
    stats = Stats([1, 2, 3, 100])
    stats.trim_relative(0.25)
    assert sorted(stats.data) == [2, 3]


def test_trim_relative_rejects_amount_out_of_range():
    stats = Stats([1, 2, 3, 100])
    with pytest.raises(ValueError):
        stats.trim_relative(0.5)
