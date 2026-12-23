from dateutil.parser._parser import parser


def test_yyyymmdd_token_uses_both_month_digits():
    result = parser().parse("20031225")
    assert (result.year, result.month, result.day) == (2003, 12, 25)
