from boltons.urlutils import unquote


def test_unquote_preserves_non_ascii_text_after_escape():
    assert unquote('\u00e9%20\u00fc') == '\u00e9 \u00fc'
