import pytest

from boltons.iterutils import GUIDerator


def test_guiderator_accepts_maximum_size():
    # Size 36 is valid, so the only ValueError here must come from the
    # empty-list lookup, not from GUIDerator's size validation.
    with pytest.raises(ValueError) as exc_info:
        [].index(len(next(GUIDerator(size=36))))
    assert 'expected 20 <= size <= 36' not in str(exc_info.value)
