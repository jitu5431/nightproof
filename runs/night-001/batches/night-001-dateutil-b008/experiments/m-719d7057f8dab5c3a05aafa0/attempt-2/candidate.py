# No valid test exists: this change is an equivalent mutant, so no test can pass on the current source and fail after it.
#
# Just before the changed line, the source runs:
#     assert len(missing) == len(key) == 1
# `missing` is a plain list, so whenever `val` is assigned it has exactly one element, and missing[0] and missing[-1] are the same object.
# If `missing` has any other length, both versions raise the same AssertionError before reaching the changed line.
# The versions could differ only with assertions disabled (python -O) and two labels sharing an index, which is outside the documented behaviour and can't be set up through append().
#
# I have left out a test function because any test that passes on the current source would also pass on the changed one.
# This mutant should be marked as equivalent and excluded, not retried.
