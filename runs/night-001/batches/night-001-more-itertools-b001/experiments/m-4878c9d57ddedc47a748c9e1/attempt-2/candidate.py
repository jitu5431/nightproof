# No valid test exists: this change does not alter behaviour (equivalent mutant).
# The changed line runs only when step < 0 and index.start is None. In that case
# has_negative_index is always True, so the whole source is cached and the local
# `start` is never read. The result comes from list(self._cache)[index], which
# uses the original slice.
# The test below checks the documented behaviour, but it passes both with and
# without the change, so it will not meet the "must fail" requirement.
from more_itertools.more import peekable


def test_negative_step_omitted_start_begins_at_last_item():
    p = peekable(iter(range(5)))
    assert p[:2:-1] == [4, 3]
