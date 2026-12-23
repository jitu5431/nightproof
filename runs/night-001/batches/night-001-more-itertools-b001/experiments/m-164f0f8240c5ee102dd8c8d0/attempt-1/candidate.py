from more_itertools.more import peekable


def test_negative_step_slice_caches_up_to_explicit_stop():
    source = iter(range(10))
    p = peekable(source)
    assert p[1:4:-1] == []
    assert next(source) == 5
    assert list(p) == [0, 1, 2, 3, 4, 6, 7, 8, 9]
