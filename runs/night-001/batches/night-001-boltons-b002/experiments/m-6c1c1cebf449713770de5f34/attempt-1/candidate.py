from boltons.statsutils import Stats


def test_get_zscore_zero_and_nonzero_std_dev():
    # mean is 2.0 and std_dev is 1.0
    spread = Stats([1, 3])
    assert spread.get_zscore(3) == 1.0
    assert spread.get_zscore(1) == -1.0

    # std_dev is 0, so the result depends only on the side of the mean
    constant = Stats([5, 5, 5])
    assert constant.get_zscore(5) == 0
    assert constant.get_zscore(6) == float('inf')
    assert constant.get_zscore(4) == float('-inf')
