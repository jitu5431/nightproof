# NOTE: this test does NOT fail after the given change, and no test can.
# The change is an equivalent mutant: "> 0" and ">= 0" differ only when
# len(self) == len(strids) == 0. In that case the original falls through every
# branch and returns (None, None, None), and the changed code calls
# _resolve_from_stridxs({}), which also returns (None, None, None).
# The test below only documents the empty-date behaviour at that boundary.
from dateutil.parser._parser import parse


def test_time_only_string_keeps_default_date():
    default = parse("2003-09-25")
    assert parse("10:30", default=default) == parse("2003-09-25 10:30")
