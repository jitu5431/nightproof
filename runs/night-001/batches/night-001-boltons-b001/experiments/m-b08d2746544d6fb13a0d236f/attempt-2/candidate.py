from boltons.iterutils import backoff_iter
import pytest


def test_backoff_iter_jitter_lower_bound_is_inclusive():
    delays = []
    with pytest.raises(ValueError):
        delays.extend(
            delay
            for jitter in (-1.0, -1.5)
            for delay in backoff_iter(1.0, 1.0, count=1, jitter=jitter)
        )
    assert len(delays) == 1
