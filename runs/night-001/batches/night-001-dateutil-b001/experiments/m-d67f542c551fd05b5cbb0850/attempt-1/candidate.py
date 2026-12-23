# No test is provided: for every year that returns a date, this change is an
# equivalent mutant, so no valid regression test can fail after it.
#
# h is always in 0..29, and the changed (h/28) only matters as part of
#   (h//28)*(1 - (h/28)*(29//(h + 1))*((21 - g)//11))
#
#   h < 28:   the outer, unchanged h//28 is 0, so the product is 0 either way.
#   h == 28:  h/28 == 1.0 == h//28, so the value is the same.
#   h == 29:  29//(h + 1) == 0, so the changed factor is multiplied by 0.
#
# i therefore has the same value and at most becomes a float. The later
# arithmetic is exact at this size, and int() is applied before datetime.date(),
# so the returned date is identical for every year datetime.date supports.
#
# Years outside that range raise an exception of the same type either way. Only
# the OverflowError message can differ, for integers too large to convert to a
# float. That is incidental interpreter text, not a documented rule of easter().
#
# This is by reasoning from the source shown; nothing was run. Recommended
# action: classify this mutant as equivalent and exclude it.
