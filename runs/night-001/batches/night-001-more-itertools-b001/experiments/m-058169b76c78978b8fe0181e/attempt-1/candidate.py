from more_itertools.more import peekable


def test_slice_with_explicit_zero_start_does_not_exhaust_source():
    source = iter(range(100))
    p = peekable(source)
    assert p[0:3] == [0, 1, 2]
    assert list(source)[-1:] == [99]
