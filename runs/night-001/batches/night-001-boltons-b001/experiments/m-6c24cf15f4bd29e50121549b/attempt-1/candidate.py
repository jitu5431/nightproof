from boltons.iterutils import GUIDerator


def test_guiderator_accepts_minimum_size():
    guid_iter = GUIDerator(size=20)
    assert len(next(guid_iter)) == 20
