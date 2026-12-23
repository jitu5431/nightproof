from boltons.iterutils import GUIDerator
import pytest


def test_guiderator_accepts_minimum_size_20():
    guid_lengths = []
    # 20 is the smallest valid size, 19 is the first one rejected
    with pytest.raises(ValueError):
        guid_lengths.extend(len(next(GUIDerator(size=size))) for size in (20, 19))
    assert guid_lengths == [20]
