# NOTE: this test cannot fail after the given change, because the change is an equivalent mutant.
# With step == -1 and index.stop None, stop is -maxsize - 1, and this branch
# only runs for start >= 0, so max(start, stop) == start in both versions.
# The test below documents the rule, but passes before and after the change.
from more_itertools.more import peekable


def test_reverse_slice_with_omitted_stop_reads_only_through_start():
    source = iter([0, 1, 2, 3, 4])
    p = peekable(source)
    assert p[2::-1] == [2, 1, 0]
    assert next(source) == 3
