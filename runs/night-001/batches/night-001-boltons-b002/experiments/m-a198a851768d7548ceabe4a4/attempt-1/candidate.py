from boltons.statsutils import Stats


def test_trim_relative_accepts_amount_below_half():
    stats = Stats([8, 1, 7, 2, 6, 3, 5, 4])
    stats.trim_relative(0.25)
    assert sorted(stats.data) == [3, 4, 5, 6]
