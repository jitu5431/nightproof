from boltons.formatutils import get_format_args


def test_get_format_args_type_from_last_char_of_multichar_spec():
    assert get_format_args("{0:03d} {price:.2f}") == ([(0, int)], [("price", float)])
