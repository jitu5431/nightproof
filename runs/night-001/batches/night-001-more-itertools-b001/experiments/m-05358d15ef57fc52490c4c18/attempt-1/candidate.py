# No valid test exists: this change is an equivalent mutant of peekable._get_slice.
#
# The changed value is assigned only when step < 0 and index.stop is None.
# In that case the local variable `stop` is never read:
#   - has_negative_index checks index.start, index.stop and step, not `stop`.
#   - if index.start is None or negative, the whole iterator is cached.
#   - otherwise rightmost is `start`, because (step < 0 and index.stop is None)
#     is true, so max(start, stop) is not evaluated.
#   - the result is list(self._cache)[index], which uses the original slice.
#
# Results, caching and source reads are therefore identical before and after
# the change, so no test can pass on the current source and fail on the mutant.
# No test_ function is given, since any would wrongly claim to detect it.
