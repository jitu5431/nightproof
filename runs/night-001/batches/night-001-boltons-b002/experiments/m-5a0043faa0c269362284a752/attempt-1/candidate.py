from boltons.statsutils import Stats


def test_get_zscore_below_mean_with_zero_std_dev():
    assert Stats([5, 5, 5]).get_zscore(4) == float('-inf')
