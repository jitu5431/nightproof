from more_itertools.more import peekable


def test_slice_with_zero_stop_does_not_exhaust_source():
    source = iter(range(10))
    p = peekable(source)
    assert p[2:0:-1] == [2, 1]
    assert next(source, None) == 3
