from boltons.urlutils import OrderedMultiDict


def test_update_extend_iterable_of_pairs_keeps_existing_values():
    omd = OrderedMultiDict()
    omd.add('a', 1)
    omd.update_extend([('a', 2), ('b', 3)])
    assert omd.items(multi=True) == [('a', 1), ('a', 2), ('b', 3)]


def test_update_extend_plain_dict_keeps_existing_values():
    omd = OrderedMultiDict()
    omd.add('a', 1)
    omd.update_extend({'a': 2})
    assert omd.getlist('a') == [1, 2]
