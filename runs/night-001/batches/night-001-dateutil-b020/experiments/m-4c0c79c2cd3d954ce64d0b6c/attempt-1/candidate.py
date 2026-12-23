from dateutil.parser._parser import parser


def test_compact_timestamp_keeps_both_minute_digits():
    result = parser().parse("20030925104941")
    assert (result.year, result.month, result.day) == (2003, 9, 25)
    assert (result.hour, result.minute, result.second) == (10, 49, 41)
