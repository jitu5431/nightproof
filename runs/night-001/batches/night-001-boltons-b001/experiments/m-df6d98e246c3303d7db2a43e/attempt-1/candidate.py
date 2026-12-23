from boltons.iterutils import backoff_iter


def test_backoff_iter_zero_start_unit_stop_keeps_int_one():
    # NOTE: the changed comparison is numerically equivalent to the original.
    # The only observable difference is the type of the value after a zero start
    # when stop == 1: int 1 currently, float 1.0 after the change. This pins that
    # incidental detail, not a documented rule (the docstring says "floats"), so
    # the change is better treated as an equivalent mutant than as a test gap.
    result = list(backoff_iter(0, 1))
    assert result == [0.0, 1]
    assert type(result[1]) is int
