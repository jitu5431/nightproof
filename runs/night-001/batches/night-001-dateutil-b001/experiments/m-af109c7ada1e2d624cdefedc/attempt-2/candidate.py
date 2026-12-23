# No valid test exists: for integer years this change never alters the result.
#
# y/100 only adds a fraction f = (y % 100)/100, with 0 <= f <= 0.99, to e, and so to p.
# All the other terms in p are integers, and p is positive here. Therefore:
#   - (p + 6)//40 and (p + 26)//30 floor to the same values as before
#   - (p + 27 + (p + 6)//40) % 31 only gains the same fraction f
#   - int(d) and int(m) drop that fraction, giving the same date
# Float rounding error (about 1e-14) is far too small to carry 0.99 up to 1, and
# when f == 0, y/100 is exact. Years above 9999 raise an error in both versions.
#
# Only a non-integer year (e.g. 2024.3) could expose a difference, and that is not
# documented behaviour. Any integer-year test that passes on the current source
# also passes after the change, so this should be recorded as an equivalent mutant.
#
# This is derived from the source shown; I have not run it.
