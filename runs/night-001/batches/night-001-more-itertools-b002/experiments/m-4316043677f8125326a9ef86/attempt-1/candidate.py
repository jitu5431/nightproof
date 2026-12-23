# NOTE: for every valid (integer) step, `step < 1` and `step < 0` are equivalent
# here, because step == 0 has already raised ValueError. Only an invalid
# fractional step tells them apart, so this test pins incidental caching
# behaviour, not a documented rule. Consider marking the mutant as equivalent.
import pytest

from more_itertools.more import peekable


def test_fractional_positive_step_with_omitted_stop_caches_all_items():
    source = iter(range(3))
    p = peekable(source)
    with pytest.raises(TypeError):
        p[0::0.5]
    assert list(source) == []
    assert list(p) == [0, 1, 2]
