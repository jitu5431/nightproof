from boltons.statsutils import Stats


def test_trim_relative_accepts_amount_within_range():
    stats = Stats([4, 1, 3, 2])
    stats.trim_relative(0.25)
    assert sorted(stats.data) == [2, 3]
