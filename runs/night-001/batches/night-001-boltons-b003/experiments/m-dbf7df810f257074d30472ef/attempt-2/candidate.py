from boltons.statsutils import Stats


def test_trim_relative_removes_both_tails():
    stats = Stats([9, 0, 8, 1, 7, 2, 6, 3, 5, 4])
    stats.trim_relative(0.2)
    assert stats.data == [2, 3, 4, 5, 6, 7]
