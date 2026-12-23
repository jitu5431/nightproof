from boltons.statsutils import Stats


def test_get_zscore_nonzero_std_dev():
    stats = Stats([1, 3])
    assert stats.get_zscore(4) == 2.0
    assert stats.get_zscore(0) == -2.0


def test_get_zscore_zero_std_dev():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(5) == 0
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
