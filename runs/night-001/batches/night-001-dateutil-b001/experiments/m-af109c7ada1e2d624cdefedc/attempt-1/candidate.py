# NOTE: no valid test can fail after this change, so the test below does NOT
# detect it. For whole-number years the change is an equivalent mutant:
#   - y/100 differs from y//100 only by a fraction in [0, 0.99], so e and p
#     gain only that fraction.
#   - (p + 6)//40 and (p + 26)//30 floor against whole-number boundaries, so
#     the fraction never changes them.
#   - d stays positive and int(d) drops the fraction, so the date is identical.
#   - Years outside datetime's range raise the same exceptions either way.
# Only a fractional year such as 2024.5 might tell them apart, and that is not
# documented behaviour. This was worked out from the source, not by running it.
# The test checks the documented Julian-to-Gregorian rule on current source.
from dateutil.easter import easter, EASTER_ORTHODOX


def test_orthodox_gregorian_conversion_after_1600():
    result = easter(2100, EASTER_ORTHODOX)
    assert (result.year, result.month, result.day) == (2100, 5, 2)
