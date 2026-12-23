from dateutil.easter import easter, EASTER_WESTERN


def test_easter_western_paschal_full_moon_28_days_after_march_21():
    result = easter(1886, EASTER_WESTERN)
    assert (result.year, result.month, result.day) == (1886, 4, 25)
