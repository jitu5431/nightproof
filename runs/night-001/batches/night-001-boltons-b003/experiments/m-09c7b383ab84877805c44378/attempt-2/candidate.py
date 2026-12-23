from boltons.iterutils import GUIDerator


def test_guiderator_reseed_salt_uses_real_hostname():
    guid_iter = GUIDerator()
    guid_iter.reseed()
    assert '<nohostname>' not in guid_iter.salt
