from more_itertools.more import sliced


def test_sliced_zero_length_is_allowed():
    assert list(sliced('ABC', 0)) == []
