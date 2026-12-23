from boltons.iterutils import chunked
import pytest


def test_chunked_rejects_zero_size():
    with pytest.raises(ValueError):
        chunked([1, 2, 3], 0)
