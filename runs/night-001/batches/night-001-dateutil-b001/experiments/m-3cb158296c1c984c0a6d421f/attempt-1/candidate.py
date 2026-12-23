No valid test exists for this one: the change doesn't alter the behaviour, so any test that passes on the current source also passes on the modified source. I haven't written a test, because it would only look like coverage.

- **Same value:** for an integer year `y`, `(y/100 - 16)//4` and `(y//100 - 16)//4` both equal `floor(y/400) - 4`. The fractional part of `y/100` is at most 0.99, so it can never push the result to the next multiple of 4. Float rounding is far too small to matter for years up to 9999, the `datetime.date` limit.
- **Same type:** the change only turns `e`, `p`, `d` and `m` into whole-number floats. The return line, `datetime.date(int(y), int(m), int(d))`, converts them back to the same integers.
- **Same errors:** years above 9999 are still rejected by `datetime.date` in both versions. Years too large for a float raise `OverflowError` in both.

This comes from working through the source, not from running anything. I recommend recording this mutant as equivalent and excluding it from the missed-rule count.
