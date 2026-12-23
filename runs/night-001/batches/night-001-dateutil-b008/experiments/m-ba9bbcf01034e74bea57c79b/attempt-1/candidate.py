from dateutil.parser._parser import ParserError, parse
import pytest


def test_four_ymd_values_with_month_and_year_known_raise_parser_error():
    with pytest.raises(ParserError):
        parse("Jan 2003 5 6")
