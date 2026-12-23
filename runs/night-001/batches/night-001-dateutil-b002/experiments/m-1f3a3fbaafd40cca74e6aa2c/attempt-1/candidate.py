# NOTE: no test can meet the "must fail after the change" requirement for integer years.
# The changed line is equivalent to the original: p + 27 is an integer, so
# int(1 + (p + 27 + (p + 6)/40) % 31) == 1 + (p + 27 + (p + 6)//40) % 31.
# The fraction added by "/" is at most 0.975 and int() always truncates it away.
# The test below pins the April/May boundary controlled by this term. It passes on
# the current source, but it will ALSO pass on the changed source.
from dateutil.easter import easter, EASTER_ORTHODOX


def test_easter_orthodox_april_may_boundary():
    assert easter(2000, EASTER_ORTHODOX).isoformat() == "2000-04-30"
    assert easter(2016, EASTER_ORTHODOX).isoformat() == "2016-05-01"
