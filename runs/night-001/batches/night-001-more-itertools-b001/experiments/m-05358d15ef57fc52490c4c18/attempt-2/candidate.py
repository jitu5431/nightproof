# No test is provided: the mutant is equivalent, so no valid test can fail on it.
#
# The change only affects the local `stop` when step < 0 and index.stop is None.
# In that case `stop` is never read:
#   - index.start is None or negative: has_negative_index is true, so the whole
#     iterator is cached and `stop` is unused.
#   - index.start >= 0: `rightmost` takes the `start` branch of the conditional,
#     so max(start, stop) is not evaluated.
# The result is list(self._cache)[index], which uses the original slice and not
# the normalized `stop`. Return values, caching and source reads are therefore
# identical for -maxsize - 1 and -maxsize + 1.
#
# Any test that passes on the current source also passes after this change.
# This mutant should be marked as equivalent rather than retried.
