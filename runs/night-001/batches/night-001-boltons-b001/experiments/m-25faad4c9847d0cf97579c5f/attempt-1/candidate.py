from boltons.iterutils import GUIDerator


def test_guiderator_accepts_maximum_size_36():
    guid_iter = GUIDerator(size=36)
    assert len(next(guid_iter)) == 36
