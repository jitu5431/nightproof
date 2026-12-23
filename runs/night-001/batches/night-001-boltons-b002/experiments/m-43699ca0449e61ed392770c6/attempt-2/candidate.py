from boltons.statsutils import Stats
import pytest


def test_trim_relative_rejects_negative_amount():
    stats = Stats([1, 2, 3, 4])
    with pytest.raises(ValueError):
        stats.trim_relative(-0.25)
