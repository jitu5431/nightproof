from dateutil.parser._parser import parser


def test_six_digit_date_uses_both_month_digits():
    result = parser().parse("991125")
    assert (result.year, result.month, result.day) == (1999, 11, 25)
