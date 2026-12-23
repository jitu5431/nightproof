from dateutil.parser._parser import parse


def test_fully_labelled_year_and_month_keep_their_labels():
    result = parse("Jan-0031")
    assert (result.year, result.month) == (31, 1)
