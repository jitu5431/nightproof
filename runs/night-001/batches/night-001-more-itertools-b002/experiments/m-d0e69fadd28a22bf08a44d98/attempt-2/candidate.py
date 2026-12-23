from more_itertools.more import peekable


def test_peekable_slice_omitted_start_does_not_exhaust_source():
    source = iter(range(6))
    p = peekable(source)
    assert p[:2] == [0, 1]
    assert list(source) == [3, 4, 5]
