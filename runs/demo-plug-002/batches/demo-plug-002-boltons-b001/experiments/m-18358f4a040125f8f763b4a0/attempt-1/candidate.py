from boltons.urlutils import OrderedMultiDict


def test_omd_eq_compares_values_of_matching_items():
    omd = OrderedMultiDict([('a', 1), ('b', 2), ('a', 3)])
    same = OrderedMultiDict([('a', 1), ('b', 2), ('a', 3)])
    different = OrderedMultiDict([('a', 4), ('b', 5), ('a', 6)])
    assert (omd == same) is True
    assert (omd == different) is False
