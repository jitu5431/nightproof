def test_negative_step_slice_caches_up_to_explicit_stop():
    source = iter(range(10))
    p = peekable(source)

    assert p[1:4:-1] == []
    assert next(source) == 5


from more_itertools.more import peekable
