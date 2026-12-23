from boltons.statsutils import Stats
import pytest


def test_trim_relative_rejects_half():
    with pytest.raises(ValueError):
        Stats([1, 2, 3, 4]).trim_relative(0.5)
