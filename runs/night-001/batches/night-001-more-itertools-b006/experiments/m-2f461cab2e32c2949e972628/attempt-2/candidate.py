from more_itertools.more import substrings_indexes


# NOTE: for a sequence whose length does not change, this mutation is equivalent:
# the extra length gives range(0), so nothing more is yielded. It is observable only
# if seq grows before iteration, which the docstring does not cover. This test pins
# that undocumented behaviour: lengths are fixed at call time. Not executed.
def test_substring_lengths_are_fixed_at_call_time():
    seq = [0]
    items = substrings_indexes(seq)
    assert seq.append(1) is None
    assert list(items) == [([0], 0, 1), ([1], 1, 2)]
