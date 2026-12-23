from more_itertools.more import peekable
import pytest


def test_fractional_step_slice_does_not_exhaust_source():
    # For integer steps, "step < 1" and "step < 0" are equivalent here because
    # zero is rejected earlier, so only an invalid fractional step differs.
    source = iter(range(10))
    p = peekable(source)
    with pytest.raises(TypeError):
        p[:2:0.5]
    # Only values up to the given index may be read from the source.
    assert next(source) == 3
