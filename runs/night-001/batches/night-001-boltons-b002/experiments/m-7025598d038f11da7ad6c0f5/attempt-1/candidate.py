from boltons.statsutils import Stats


def test_trim_relative_accepts_zero_amount():
    stats = Stats([3, 1, 2])
    stats.trim_relative(0.0)
    assert sorted(stats.data) == [1, 2, 3]
