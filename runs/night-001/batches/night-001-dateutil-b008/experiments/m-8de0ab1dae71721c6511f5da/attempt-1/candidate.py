# NOTE: no test can fail after this change, because the mutant is equivalent.
# The line just before it asserts len(missing) == len(key) == 1, so key has
# exactly one element and key[0] and key[-1] are always the same object.
# The test below covers the rule (the third element is inferred when two are
# known), but it passes on both the original and the changed source.
from dateutil.parser._parser import parse


def test_day_is_inferred_when_year_and_month_are_identified():
    result = parse("2003-Sep-25")
    assert (result.year, result.month, result.day) == (2003, 9, 25)
