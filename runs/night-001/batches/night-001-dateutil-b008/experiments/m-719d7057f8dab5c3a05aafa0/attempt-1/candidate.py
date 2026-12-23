# No valid regression test exists: the change is an equivalent mutant.
#
# In _resolve_from_stridxs, the line just before the changed one is:
#     assert len(missing) == len(key) == 1
# So whenever the changed line runs, `missing` is a list with exactly one
# element, and missing[0] and missing[-1] are the same object. If `missing`
# has any other length, both versions raise the same AssertionError first.
#
# The two versions could differ only with assertions disabled (python -O) and
# inconsistent indices, which is not documented behaviour. No test is defined
# here because any test that passes on the current source would also pass after
# the change.
