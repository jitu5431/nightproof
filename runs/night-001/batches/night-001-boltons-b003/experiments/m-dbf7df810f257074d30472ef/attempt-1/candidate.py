from boltons.statsutils import Stats


def test_trim_relative_removes_both_extremes():
    stats = Stats([9, 0, 5, 3, 7, 1, 8, 2, 6, 4])
    stats.trim_relative(0.2)
    assert sorted(stats.data) == [2, 3, 4, 5, 6, 7]
