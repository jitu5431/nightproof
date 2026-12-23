from boltons.statsutils import Stats


def test_get_zscore_zero_std_dev_value_equal_to_mean():
    assert Stats([5, 5, 5]).get_zscore(5) == 0
