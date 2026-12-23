from boltons.urlutils import URL


def test_navigate_network_path_reference_uses_dest_port():
    navd = URL('http://a.b:9000/c/d').navigate('//newhost:8080/x')
    assert navd.port == 8080
    assert navd.to_text() == 'http://newhost:8080/x'
