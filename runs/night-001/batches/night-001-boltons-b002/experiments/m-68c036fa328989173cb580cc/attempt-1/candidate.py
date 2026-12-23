from boltons.statsutils import Stats


def test_get_zscore_returns_fractional_value():
    # mean is 2.0 and std_dev is 2.0
    stats = Stats([0, 4])
    assert stats.get_zscore(3) == 0.5
