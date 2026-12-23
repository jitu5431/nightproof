from more_itertools.more import peekable


def test_slice_from_explicit_zero_does_not_exhaust_source():
    source = iter(range(10))
    p = peekable(source)
    assert p[0:2] == [0, 1]
    assert 9 in list(source)
