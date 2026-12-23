# NOTE: no test can fail after the given change, because it is behaviourally equivalent.
# Any fname_list with more than one element raises ValueError before the changed line,
# and re.split never returns an empty list, so fname_list[0] is always fname_list[-1].
# The tests below pin the surrounding behaviour, but pass both before and after the change.
import pytest

from boltons.formatutils import get_format_args


def test_get_format_args_simple_fields():
    assert get_format_args("{noun} is {1:d} years old{punct}") == (
        [(1, int)],
        [("noun", str), ("punct", str)],
    )


def test_get_format_args_rejects_compound_field():
    with pytest.raises(ValueError):
        get_format_args("{noun.attr}")


def test_get_format_args_rejects_anonymous_field():
    with pytest.raises(ValueError):
        get_format_args("{}")
