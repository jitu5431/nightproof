# NOTE: no test can fail on this change, because the mutant is equivalent.
# The two conditions differ only for 1599 < y <= 1600. At y == 1600 the extra
# term is 16 - 16 - (16 - 16)//4 == 0, so e stays 10 whether or not the branch
# runs. The test below pins the correct boundary value, but it passes both
# before and after the change and should not be counted as detecting it.
from dateutil.easter import easter, EASTER_ORTHODOX


def test_easter_orthodox_1600_boundary():
    assert easter(1600, EASTER_ORTHODOX).isoformat() == "1600-04-02"
