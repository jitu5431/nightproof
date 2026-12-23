# No valid test exists: this change is an equivalent mutant.
# _get_slice raises ValueError('slice step cannot be zero') when step == 0,
# before `rightmost` is computed. At the changed line step is therefore always
# nonzero, so `step <= 0` and `step < 0` give the same result for every integer
# step (step=None is normalized to 1).
# No test within the given constraints can pass on the current source and fail
# after the change, so no test_ function is provided. This is from reading the
# source; nothing was run.
