from boltons.formatutils import get_format_args


def test_get_format_args_type_from_last_char_of_spec():
    assert get_format_args("{0:05d} {price:.2f}") == (
        [(0, int)],
        [("price", float)],
    )
