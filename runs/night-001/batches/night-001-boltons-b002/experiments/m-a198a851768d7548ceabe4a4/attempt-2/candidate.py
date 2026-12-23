import pytest
from boltons.statsutils import Stats


def test_trim_relative_rejects_half():
    stats = Stats([1, 2, 3, 4])
    with pytest.raises(ValueError):
        stats.trim_relative(0.5)
