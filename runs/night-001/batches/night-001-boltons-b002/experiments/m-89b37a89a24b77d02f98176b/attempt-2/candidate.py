# NOTE: this test does NOT fail under the given change, and no valid numeric test can.
# `value == mean` returns 0 before the changed line is reached, so for real numbers
# `value > mean` and `value >= mean` are equivalent there (NaN fails both).
# Only a contrived object with inconsistent comparisons, or a check on the operator
# named in a TypeError message, could tell them apart, and neither is the documented
# rule. This change should be classed as an equivalent mutant.
# The test below only covers the documented zero-deviation behaviour.
from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(5) == 0
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
