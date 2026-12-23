# NOTE: this change cannot be caught by any test using valid integer years.
# It is an equivalent mutant: p is always an integer >= -6, so
# int(1 + (p + 27 + (p + 6)/40) % 31) == 1 + (p + 27 + (p + 6)//40) % 31.
# The extra fraction is at most 39/40 and is dropped by int(d) in the return.
# The test below pins the boundary where (p + 6)//40 goes from 0 to 1. It passes
# on the current source, but it will also pass after the change (not executed).
import datetime

from dateutil.easter import easter, EASTER_ORTHODOX


def test_easter_orthodox_day_correction_boundary():
    assert easter(2006, EASTER_ORTHODOX).isoformat() == "2006-04-23"
    assert easter(2011, EASTER_ORTHODOX).isoformat() == "2011-04-24"
