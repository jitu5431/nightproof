from more_itertools.more import peekable


def test_nonnegative_slice_does_not_exhaust_source():
    source = iter(range(100))
    p = peekable(source)
    assert p[1:4] == [1, 2, 3]
    assert 99 in source
