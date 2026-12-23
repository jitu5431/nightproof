from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev_value_above_mean():
    assert Stats([5, 5, 5]).get_zscore(6) == float('inf')


def test_get_zscore_zero_std_dev_value_below_mean():
    assert Stats([5, 5, 5]).get_zscore(4) == float('-inf')
