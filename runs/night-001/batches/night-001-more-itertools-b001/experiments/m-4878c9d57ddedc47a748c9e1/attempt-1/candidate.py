# No test can fail after this change: it is an equivalent mutant.
# When step < 0 and index.start is None, has_negative_index is always True, so
# the branch that reads the local `start` is skipped, and the result comes from
# list(self._cache)[index], which uses the original slice.
# The test below checks the documented behaviour, but it passes both with and
# without the change, so it should not be counted as detecting it.
from more_itertools.more import peekable


def test_negative_step_omitted_start_begins_at_last_item():
    p = peekable(iter(range(5)))
    assert p[:1:-1] == [4, 3, 2]
    assert list(p) == [0, 1, 2, 3, 4]
