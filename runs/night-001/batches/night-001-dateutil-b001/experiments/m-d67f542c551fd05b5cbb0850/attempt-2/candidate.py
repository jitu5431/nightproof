No valid test exists for this one: the change doesn't alter what `easter()` returns, so any test that passes on the current source also passes after it. I haven't run anything; this comes from working through the formula.

`h` is a value mod 30, and the changed factor `h/28` only appears inside `(h//28)*(1 - (h/28)*(29//(h + 1))*((21 - g)//11))`:

- **`h < 28`:** the outer `h//28` is 0, so the whole term is 0 either way.
- **`h == 28`:** `h/28` is exactly `1.0`, equal to `h//28`.
- **`28 < h < 30`:** `29//(h + 1)` is 0, so the changed factor is multiplied by 0. This also covers fractional years.

The only difference is that `i`, `j`, `p`, `d` and `m` become floats holding the same whole numbers. The final `datetime.date(int(y), int(m), int(d))` converts them back, so the returned date is identical.

I'm not supplying a test file, because it would pass on both versions and wrongly suggest the rule is now covered. This mutant should be recorded as **equivalent** and excluded, not retried. The earlier rejection was about grammar, but fixing the grammar wouldn't make a test able to catch this change.
