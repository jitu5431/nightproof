from boltons.iterutils import backoff_iter


# NOTE: the changed line only differs when cur == stop, where the sole visible
# effect is int 1 versus float 1.0 (start=0, stop=1). This pins current behaviour,
# not a documented rule: the docstring promises floats, so the change is arguably
# equivalent or even an improvement.
def test_backoff_iter_zero_start_reaching_stop_exactly():
    assert repr(list(backoff_iter(0, 1, count=2))) == "[0.0, 1]"
