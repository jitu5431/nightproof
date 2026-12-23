# NOTE: this test cannot fail after the given change, because that change does not
# alter behaviour for any valid integer year. p + 26 is always positive, so
# int(3 + (p + 26)/30) == 3 + (p + 26)//30: the int(m) call in the return
# statement already truncates the fraction. No legitimate regression test can
# tell the two versions apart. The test below only pins the month boundaries
# that this line computes.
from dateutil.easter import easter, EASTER_ORTHODOX, EASTER_WESTERN


def test_easter_month_boundaries():
    western_march = easter(2024, EASTER_WESTERN)
    assert (western_march.month, western_march.day) == (3, 31)

    western_april = easter(2018, EASTER_WESTERN)
    assert (western_april.month, western_april.day) == (4, 1)

    orthodox_april = easter(2000, EASTER_ORTHODOX)
    assert (orthodox_april.month, orthodox_april.day) == (4, 30)

    orthodox_may = easter(2021, EASTER_ORTHODOX)
    assert (orthodox_may.month, orthodox_may.day) == (5, 2)
