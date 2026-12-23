import pytest

from boltons.cacheutils import ThresholdCounter


def test_threshold_counter_rejects_threshold_of_one_or_more():
    with pytest.raises(ValueError):
        ThresholdCounter(threshold=1)
    with pytest.raises(ValueError):
        ThresholdCounter(threshold=1.5)
