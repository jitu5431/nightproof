from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev_value_above_mean():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
    assert stats.get_zscore(5) == 0
