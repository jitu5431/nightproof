from more_itertools.more import dl_split


def test_dl_split_separates_high_and_low_components():
    assert dl_split(1.0 + 2.0**-30) == (1.0, 2.0**-30)
