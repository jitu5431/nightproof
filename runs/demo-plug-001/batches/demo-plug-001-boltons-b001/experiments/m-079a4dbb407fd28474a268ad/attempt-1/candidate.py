from boltons.urlutils import URL


def test_to_text_without_scheme_does_not_insert_slash_before_relative_path():
    url = URL.from_parts(scheme='', host='example.com', path_parts=('a', 'b'))
    assert url.to_text() == '//example.coma/b'
