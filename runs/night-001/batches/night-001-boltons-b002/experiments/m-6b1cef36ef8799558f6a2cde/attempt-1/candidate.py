import pytest

from boltons.cacheutils import ThresholdCounter


def test_threshold_counter_rejects_zero_threshold():
    with pytest.raises(ValueError):
        ThresholdCounter(threshold=0)
