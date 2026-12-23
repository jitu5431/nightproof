from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev_below_mean():
    assert Stats([5, 5, 5]).get_zscore(4) == float('-inf')
