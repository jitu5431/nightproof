from boltons.statsutils import Stats


def test_trim_relative_removes_fraction_from_each_end():
    stats = Stats([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    assert stats.trim_relative(0.2) is None
    assert stats.data == [2, 3, 4, 5, 6, 7]
