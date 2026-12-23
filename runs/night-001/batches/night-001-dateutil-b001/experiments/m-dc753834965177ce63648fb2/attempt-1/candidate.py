# NOTE: this test cannot fail on the given change, and no test can: the change is
# an equivalent mutant. "y > 1600" and "y > 1601" differ only for y == 1601, where
# the skipped adjustment is 1601//100 - 16 - (1601//100 - 16)//4 == 0, so e == 10
# either way. The test below only pins the correct date at that boundary.
from dateutil.easter import easter, EASTER_ORTHODOX


def test_easter_orthodox_1601_boundary():
    result = easter(1601, EASTER_ORTHODOX)
    assert (result.year, result.month, result.day) == (1601, 4, 22)
