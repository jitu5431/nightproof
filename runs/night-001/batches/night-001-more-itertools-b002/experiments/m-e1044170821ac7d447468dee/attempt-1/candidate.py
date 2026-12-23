# No valid regression test exists: this change is an equivalent mutant.
#
# The changed condition only matters when step == -1 and index.stop is None.
# In that case, _get_slice has already set stop = -maxsize - 1.
# The else branch is only reached when has_negative_index is false, so
# index.start is given and start >= 0.
# Therefore max(start, stop) == max(start, -maxsize - 1) == start, which is
# the same value the original branch returns.
#
# rightmost, n, the number of items read from the source, the cache and the
# returned list are all identical before and after the change. A test that
# passes on the current source therefore also passes on the changed source.
#
# No test_ function is defined here, because it would falsely appear to cover
# this change. This was determined by reading the source; nothing was run.
