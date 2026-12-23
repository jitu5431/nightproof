import pytest

from boltons.cacheutils import ThresholdCounter


def test_threshold_counter_rejects_threshold_of_one():
    with pytest.raises(ValueError):
        ThresholdCounter(threshold=1)
