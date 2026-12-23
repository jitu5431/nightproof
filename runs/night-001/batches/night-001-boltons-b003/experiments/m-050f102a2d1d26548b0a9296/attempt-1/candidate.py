from boltons.iterutils import chunked
import pytest


def test_chunked_zero_size_raises_value_error():
    with pytest.raises(ValueError):
        chunked([1, 2, 3], 0)
