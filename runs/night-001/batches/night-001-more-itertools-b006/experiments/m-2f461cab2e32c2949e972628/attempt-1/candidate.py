from more_itertools.more import substrings_indexes


def test_lengths_are_bounded_by_size_at_call_time():
    # For an unmodified sequence the changed range yields identical output (the
    # extra length has no start positions). It only shows if the sequence grows
    # before iteration, which is current behaviour but not explicitly documented.
    seq = [0]
    result = substrings_indexes(seq)
    seq.append(1)
    assert list(result) == [([0], 0, 1), ([1], 1, 2)]
