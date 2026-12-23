from boltons.statsutils import Stats


def test_trim_relative_removes_extremes_from_both_ends():
    stats = Stats([9, 0, 8, 1, 7, 2, 6, 3, 5, 4])
    stats.trim_relative(0.2)
    assert sorted(stats.data) == [2, 3, 4, 5, 6, 7]


def test_trim_relative_keeps_data_when_nothing_to_trim():
    stats = Stats([3, 1, 2])
    stats.trim_relative(0.1)
    assert sorted(stats.data) == [1, 2, 3]
