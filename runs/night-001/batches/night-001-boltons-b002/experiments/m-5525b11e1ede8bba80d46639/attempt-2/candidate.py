from boltons.statsutils import Stats


def test_trim_relative_removes_extremes():
    stats = Stats([5, 1, 4, 2, 3])
    stats.trim_relative(0.2)
    assert stats.data == [2, 3, 4]
