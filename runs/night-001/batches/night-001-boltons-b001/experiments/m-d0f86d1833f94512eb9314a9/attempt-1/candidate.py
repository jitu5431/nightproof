import pytest
from boltons.iterutils import backoff_iter


def test_backoff_iter_rejects_count_of_minus_one():
    with pytest.raises(ValueError):
        list(backoff_iter(1.0, 10.0, count=-1))
