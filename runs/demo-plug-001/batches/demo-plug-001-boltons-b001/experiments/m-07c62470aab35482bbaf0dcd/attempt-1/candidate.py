from boltons.urlutils import OrderedMultiDict
import pytest


def test_init_accepts_zero_or_one_positional_argument():
    assert OrderedMultiDict().items(multi=True) == []
    omd = OrderedMultiDict([('a', 1), ('b', 2), ('a', 3)])
    assert omd.items(multi=True) == [('a', 1), ('b', 2), ('a', 3)]


def test_init_rejects_more_than_one_positional_argument():
    with pytest.raises(TypeError):
        OrderedMultiDict([('a', 1)], [('b', 2)])
