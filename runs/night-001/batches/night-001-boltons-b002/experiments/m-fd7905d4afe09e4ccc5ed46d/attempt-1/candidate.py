import pytest

from boltons.formatutils import get_format_args


def test_get_format_args_rejects_single_attribute_access():
    with pytest.raises(ValueError):
        get_format_args("{noun.name}")


def test_get_format_args_rejects_single_index_access():
    with pytest.raises(ValueError):
        get_format_args("{noun[0]}")
