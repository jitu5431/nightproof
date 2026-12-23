# NOTE: this test does NOT fail after the given change, and no valid test can.
# The changed value of `stop` is assigned only when step < 0 and index.stop is
# None. In that case it is never used:
#   - has_negative_index looks at index.start, index.stop and step, not `stop`;
#   - rightmost is `start` whenever step < 0 and index.stop is None;
#   - the result is list(self._cache)[index], which uses the original slice.
# The change is therefore an equivalent mutant with no observable effect.
# The test below only pins the documented behaviour closest to the changed line.
from more_itertools.more import peekable


def test_negative_step_with_omitted_stop_reads_only_up_to_start():
    source = iter(range(10))
    p = peekable(source)
    assert p[3::-1] == [3, 2, 1, 0]
    assert next(source) == 4
