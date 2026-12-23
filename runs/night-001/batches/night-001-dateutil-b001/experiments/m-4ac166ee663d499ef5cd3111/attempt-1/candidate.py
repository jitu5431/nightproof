# No valid regression test exists: this change is an equivalent mutant.
#
# The change replaces "+ 15" with "- 15" inside "(...) % 30". The two operands
# differ by exactly 30, and Python's % with a positive modulus gives the same
# result for integers that differ by a multiple of 30, including negative ones:
#     (x + 15) % 30 == (x - 15) % 30   for every integer x
#
# So h, and therefore i, j, p and the returned date, are identical for every
# integer year. The Julian and Orthodox methods never reach this line.
# No test of documented behaviour can pass on the current source and fail after
# the change, so no test_ function is given here. Any test added would pass on
# both versions and wrongly suggest that the change had been caught.
#
# This is from reasoning about the supplied source; nothing was executed.
# Suggested action: classify this mutation as equivalent and exclude it.
