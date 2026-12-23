# No valid regression test exists: this change is an equivalent mutant.
#
# Let k = y//100 - 16 (an integer) and y/100 - 16 = k + f, with 0 <= f < 1.
# Then (k + f)//4 == k//4, because adding less than 1 to an integer cannot
# reach the next multiple of 4. Years are limited to 1..9999 by datetime.date,
# so float rounding does not alter this for any integer year.
#
# The only other effect is that e becomes a float, and the final
# int(m) and int(d) conversions remove that difference exactly.
#
# easter(year, EASTER_ORTHODOX) therefore returns the same date before and after
# the change for every valid integer year. Only undocumented behaviour could
# differ, such as fractional years a rounding error below a century, or the
# overflow message text for enormous years. Neither is the documented rule, so
# no test is given. This mutant should be classified as equivalent.
