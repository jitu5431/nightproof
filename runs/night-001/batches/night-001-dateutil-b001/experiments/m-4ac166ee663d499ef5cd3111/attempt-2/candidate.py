# No valid test exists: this change does not alter behaviour (equivalent mutant).
#
# The two versions of h differ only in "+ 15" versus "- 15" inside "% 30".
# (x + 15) - (x - 15) == 30, so (x + 15) % 30 == (x - 15) % 30 for every
# integer x, and Python's % returns a result in 0..29 even when x - 15 is negative.
# So h, i, j and the returned date are identical for every integer year.
#
# Any test that passes on the current source also passes after this change, so
# I have not written one that only appears to cover it. This is by reasoning; I ran nothing.
# Mark this mutation as equivalent and exclude it, rather than retrying.
