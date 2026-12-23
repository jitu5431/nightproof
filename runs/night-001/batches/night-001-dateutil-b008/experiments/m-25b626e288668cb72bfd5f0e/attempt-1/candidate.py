from dateutil.parser._parser import parse


def test_single_zero_padded_year_is_resolved_as_year():
    assert parse("0015-").year == 15
