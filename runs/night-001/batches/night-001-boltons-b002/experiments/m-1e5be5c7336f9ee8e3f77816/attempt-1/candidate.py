from boltons.statsutils import Stats


def test_get_zscore_subtracts_nonzero_mean():
    stats = Stats([1, 3])
    assert stats.get_zscore(3) == 1.0
    assert stats.get_zscore(2) == 0.0
    assert stats.get_zscore(1) == -1.0
