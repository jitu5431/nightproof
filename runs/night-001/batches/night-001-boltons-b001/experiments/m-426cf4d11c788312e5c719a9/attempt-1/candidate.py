import pytest

from boltons.iterutils import GUIDerator


def test_guiderator_rejects_size_just_below_minimum():
    with pytest.raises(ValueError):
        GUIDerator(size=19)
