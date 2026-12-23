# NOTE: this test does NOT fail after the change; the mutant appears equivalent.
# The two versions differ only when n == cache_len, where the original runs
# self._cache.extend(islice(self._it, 0)), which reads and caches nothing.
# The only differences I found are incidental, not documented: a float bound
# raises ValueError instead of TypeError, and a custom iterator could observe
# an extra __iter__ call. I did not pin either one as a rule.
# The test below covers the n == cache_len boundary and passes on both versions.
# I have not run it.
from more_itertools.more import peekable


def test_slice_at_cache_boundary_does_not_advance_source():
    source = iter(range(5))
    p = peekable(source)
    assert p[2] == 2
    assert p[0:2] == [0, 1]
    assert next(source) == 3
