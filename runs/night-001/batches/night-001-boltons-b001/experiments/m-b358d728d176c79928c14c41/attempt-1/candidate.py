from boltons.iterutils import backoff_iter


def test_backoff_iter_positive_jitter_stays_within_base_curve():
    base = 8.0
    values = list(backoff_iter(base, base, count=200, jitter=1.0))
    assert len(values) == 200
    assert all(0.0 <= value <= base for value in values)
