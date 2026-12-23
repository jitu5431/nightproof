from more_itertools.more import peekable


def test_peekable_index_minus_one_returns_last_remaining_item():
    p = peekable(['a', 'b', 'c'])
    assert p[-1] == 'c'
    assert list(p) == ['a', 'b', 'c']
