from more_itertools.more import peekable


def test_index_zero_caches_only_first_item():
    source = iter([10, 20, 30])
    p = peekable(source)
    assert p[0] == 10
    assert next(source) == 20
