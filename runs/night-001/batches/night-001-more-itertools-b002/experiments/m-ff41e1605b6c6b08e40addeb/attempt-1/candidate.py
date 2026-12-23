from more_itertools.more import peekable


def test_peekable_slice_with_zero_stop_does_not_cache_remaining_items():
    source = iter(range(10))
    p = peekable(source)
    assert p[3:0:-1] == [3, 2, 1]
    assert list(source) == [4, 5, 6, 7, 8, 9]
