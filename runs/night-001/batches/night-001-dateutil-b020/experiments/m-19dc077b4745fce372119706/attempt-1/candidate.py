from dateutil.parser._parser import parser


def test_compact_datetime_token_uses_both_hour_digits():
    result = parser().parse("201109231536")
    assert (result.year, result.month, result.day) == (2011, 9, 23)
    assert (result.hour, result.minute) == (15, 36)
