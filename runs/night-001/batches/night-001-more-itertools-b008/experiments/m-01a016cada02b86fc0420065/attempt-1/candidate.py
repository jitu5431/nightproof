from more_itertools.more import sliced


def test_sliced_zero_n_yields_nothing():
    assert list(sliced('ABC', 0)) == []
