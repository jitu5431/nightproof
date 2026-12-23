# NOTE: this test does NOT fail after the given change, and no legitimate test can.
# The change is an equivalent mutant: "if value == mean: return 0" runs first, so
# "value >= mean" is only reached when value != mean, where it matches "value > mean"
# for every ordinary number (for NaN, both comparisons are False).
# Only an artificial object with inconsistent comparison operators could tell them
# apart, and that is not documented behaviour. Treat this change as unkillable.
# The test below only covers the documented zero-deviation results. It has not been run.
from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(5) == 0
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
