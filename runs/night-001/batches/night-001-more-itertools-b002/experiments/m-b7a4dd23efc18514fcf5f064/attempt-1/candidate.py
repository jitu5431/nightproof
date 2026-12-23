# No valid regression test exists: this change is an equivalent mutant.
# `step <= 0` differs from `step < 0` only when step == 0, but _get_slice has
# already raised ValueError('slice step cannot be zero') before reaching that line.
# For every step that gets there (step > 0 or step < 0), both conditions give the
# same result, so return values, caching and source reads are all identical.
# Only a contrived step object with inconsistent comparison operators could tell
# them apart, and that is not documented behaviour.
# No test is included, because any honest test that passes on the current source
# would also pass after the change.
