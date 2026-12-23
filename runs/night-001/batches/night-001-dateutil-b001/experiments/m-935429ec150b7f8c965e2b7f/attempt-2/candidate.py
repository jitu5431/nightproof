# No valid test exists: this change is an equivalent mutant, so nothing can fail on it.
#
# "y > 1600" and "y > 1599" differ only for 1599 < y <= 1600 (method 2).
# For y == 1600 the extra branch computes:
#     e = 10 + 1600//100 - 16 - (1600//100 - 16)//4
#       = 10 + 16 - 16 - 0//4
#       = 10
# which is the value e already had. For a fractional year such as 1599.5:
#     e = 10 + 15 - 16 - (-1)//4 = 10 - 1 + 1 = 10
# which is also unchanged.
#
# easter(year, EASTER_ORTHODOX) therefore returns the same date for every year
# with or without the change. A test asserting easter(1600, EASTER_ORTHODOX)
# would pass on both versions, so it would be rejected again.
#
# No test is supplied. This mutant should be marked equivalent and excluded.
