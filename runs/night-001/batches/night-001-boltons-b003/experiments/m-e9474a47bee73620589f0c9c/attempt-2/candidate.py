from boltons.statsutils import Stats


def test_trim_relative_removes_extremes():
    stats = Stats([5, 1, 100, 3, 4, 2, 6, 7, 8, -100])
    stats.trim_relative(0.1)
    assert stats.data == [1, 2, 3, 4, 5, 6, 7, 8]
