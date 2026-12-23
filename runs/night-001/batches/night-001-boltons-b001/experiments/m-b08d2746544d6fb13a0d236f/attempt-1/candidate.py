from boltons.iterutils import backoff_iter


def test_backoff_iter_accepts_jitter_of_exactly_minus_one():
    values = list(backoff_iter(1.0, 8.0, count=4, jitter=-1.0))
    assert len(values) == 4
    assert all(base <= value <= 2 * base for base, value in zip([1.0, 2.0, 4.0, 8.0], values))
