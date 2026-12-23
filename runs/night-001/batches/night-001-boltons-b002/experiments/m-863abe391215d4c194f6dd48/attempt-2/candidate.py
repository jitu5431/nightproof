# NOTE: this test does NOT fail after the given change, and I believe no legitimate test can.
# The `value == mean` check (inferred from the diff context; the supplied source is
# truncated before get_zscore) returns 0 before the changed line is reached. For real
# numbers, `value <= mean` then equals `value < mean`, and NaN is False for both.
# The change is an equivalent mutant and should be excluded, not retried.
# The test below only documents the zero-deviation behaviour.
from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(5) == 0
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
