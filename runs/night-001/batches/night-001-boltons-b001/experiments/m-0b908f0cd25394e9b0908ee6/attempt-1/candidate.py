import pytest
from boltons.iterutils import GUIDerator


def test_guiderator_rejects_size_37():
    with pytest.raises(ValueError):
        GUIDerator(size=37)
