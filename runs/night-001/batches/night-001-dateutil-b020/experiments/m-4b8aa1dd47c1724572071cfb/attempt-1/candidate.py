# NOTE: this test is not expected to fail after the given change. The method body was
# not in the supplied source, but in upstream dateutil this branch is guarded by
# "elif len_li in (8, 12, 14):". If that holds here, "len_li > 8" and "len_li > 9"
# are equivalent for every reachable input, so no test can tell them apart.
# The test only pins the documented YYYYMMDD[hhmm[ss]] behaviour. I have not run it.
from dateutil.parser._parser import parser


def test_compact_date_with_optional_time():
    default = parser().parse("2001-02-03 04:05:06")

    date_only = parser().parse("20030925", default=default)
    assert date_only.isoformat() == "2003-09-25T04:05:06"

    with_minutes = parser().parse("200309251049", default=default)
    assert with_minutes.isoformat() == "2003-09-25T10:49:06"

    with_seconds = parser().parse("20030925104941", default=default)
    assert with_seconds.isoformat() == "2003-09-25T10:49:41"
