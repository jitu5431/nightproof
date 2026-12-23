from boltons.iterutils import GUIDerator
import pytest


def test_guiderator_rejects_size_below_minimum():
    with pytest.raises(ValueError):
        GUIDerator(size=19)


def test_guiderator_rejects_size_above_maximum():
    with pytest.raises(ValueError):
        GUIDerator(size=37)


def test_guiderator_accepts_boundary_sizes():
    assert len(next(GUIDerator(size=20))) == 20
    assert len(next(GUIDerator(size=36))) == 36
