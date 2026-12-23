# NOTE: this test will NOT fail after the given change, and I believe no valid test can.
# In dateutil, this code sits under `elif len_li in (8, 12, 14):`, so len_li is never 9
# and `len_li > 8` and `len_li > 9` behave identically (an equivalent mutant).
# That branch line is from my knowledge of dateutil: the supplied source is cut off before it.
# The mutant should be marked equivalent. The test below only pins the nearest real rule.
from dateutil.parser._parser import parse


def test_compact_date_reads_time_only_when_digits_follow_the_date():
    default = parse("2001-02-03 04:05:06")
    assert parse("20030925", default=default).isoformat() == "2003-09-25T04:05:06"
    assert parse("200309251049", default=default).isoformat() == "2003-09-25T10:49:06"
