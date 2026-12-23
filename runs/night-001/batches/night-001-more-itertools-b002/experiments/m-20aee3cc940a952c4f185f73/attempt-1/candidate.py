from more_itertools.more import peekable


def test_getitem_caches_only_up_to_given_index():
    source = iter(range(10))
    p = peekable(source)
    assert p[0] == 0
    assert p[2] == 2
    assert next(source) == 3
