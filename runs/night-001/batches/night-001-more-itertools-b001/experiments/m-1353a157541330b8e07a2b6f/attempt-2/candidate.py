# No valid test exists: this change is an equivalent mutant, so no behaviour differs.
#
# The changed line only runs when step < 0 and index.stop is None. The local
# `stop` it assigns is never read in that case:
#   - if start is None or negative, has_negative_index is true and the whole
#     iterator is cached without using `stop`;
#   - otherwise `rightmost = start if (step < 0 and index.stop is None) else
#     max(start, stop)` picks `start`, so max(start, stop) is not evaluated.
# The result comes from `list(self._cache)[index]`, which uses the original
# slice and not the normalized `stop`.
#
# Return values, cached items and source reads are therefore identical with and
# without the change. Any test that passes on the current source also passes on
# the changed source, so I have not written one that claims to detect it.
# This mutant should be marked as equivalent and not retried.
