from boltons.statsutils import Stats


def test_trim_relative_removes_extremes_from_both_ends():
    stats = Stats([5, 1, 9, 3, 7, 2, 10, 4, 8, 6])
    stats.trim_relative(0.2)
    assert sorted(stats.data) == [3, 4, 5, 6, 7, 8]


def test_trim_relative_keeps_data_when_trim_rounds_to_zero():
    stats = Stats([3, 1, 2])
    stats.trim_relative(0.1)
    assert sorted(stats.data) == [1, 2, 3]
