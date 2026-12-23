from dateutil.parser._parser import parse


def test_labelled_year_and_month_are_not_reinterpreted_as_day():
    result = parse("0031-Jan")
    assert (result.year, result.month) == (31, 1)
