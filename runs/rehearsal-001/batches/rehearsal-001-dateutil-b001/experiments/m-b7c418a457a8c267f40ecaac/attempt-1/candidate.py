from dateutil._common import weekday


def test_weekdays_with_same_n_but_different_day_are_not_equal():
    assert (weekday(0, 1) == weekday(1, 1)) is False
