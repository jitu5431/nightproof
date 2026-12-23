from boltons.statsutils import Stats


def test_trim_relative_accepts_zero_amount():
    stats = Stats([3, 1, 2])
    stats.trim_relative(0.0)
    assert stats.data == [3, 1, 2]
