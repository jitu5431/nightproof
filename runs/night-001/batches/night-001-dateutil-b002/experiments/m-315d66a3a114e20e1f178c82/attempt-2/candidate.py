# No regression test is provided: for integer years this change is an equivalent mutant.
#
# m is only used through int(m), and int() truncates toward zero.
# p is never below -6 (i >= 0, j <= 6, e >= 0), so p + 26 >= 20 is always positive.
# For positive values, truncation and floor agree:
#     int(3 + (p + 26)/30) == 3 + (p + 26)//30
# p is also far too small, for any year datetime.date accepts (1 to 9999),
# for float rounding to carry the quotient up to the next integer.
# Years outside that range raise the same exception types before and after the change.
#
# So easter() returns the same date for every supported year and all three methods,
# and no assertion on documented behaviour can pass on the current source and fail
# after the change. Only contrived fractional float years could expose a rounding
# difference, and those are not a documented input.
#
# This is reasoned from the supplied source; nothing was executed.
# Recommended action: classify this mutant as equivalent and exclude it.
