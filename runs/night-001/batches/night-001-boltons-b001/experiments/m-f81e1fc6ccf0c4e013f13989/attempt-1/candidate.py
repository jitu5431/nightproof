import pytest

from boltons.iterutils import GUIDerator


def test_guiderator_rejects_size_above_maximum():
    with pytest.raises(ValueError):
        GUIDerator(size=37)
