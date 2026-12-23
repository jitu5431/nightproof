from dateutil.parser._parser import parser


def test_six_digits_with_fraction_and_no_date_is_hhmmss():
    result = parser().parse("123456.5")
    assert (result.hour, result.minute, result.second, result.microsecond) == (12, 34, 56, 500000)
