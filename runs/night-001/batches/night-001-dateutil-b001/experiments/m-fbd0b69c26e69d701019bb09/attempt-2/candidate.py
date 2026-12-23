from dateutil.easter import easter


def test_easter_western_epact_28_with_low_golden_number():
    assert easter(1810).isoformat() == "1810-04-22"
