# No valid regression test exists: this change is an equivalent mutant.
#
# "> 0" and "> -1" differ only when len(self) == len(strids) == 0 (empty _ymd).
# - Original: the condition is False, no later branch matches length 0, and
#   resolve_ymd returns the initial (None, None, None).
# - Mutated: _resolve_from_stridxs({}) is called, its assert 0 == 0 holds, "out"
#   is {}, and it returns (out.get('y'), out.get('m'), out.get('d')), which is
#   also (None, None, None).
#
# Neither path mutates state or raises, so the result is identical for every
# input, and yearfirst/dayfirst are not used on either path. Only patching or
# spying on the private _resolve_from_stridxs could tell them apart, which the
# constraints forbid and which would not test documented behaviour.
#
# This file therefore deliberately defines no test_ function: any test that
# passes on the current source would also pass after the change.
# This was determined by reading the supplied source; nothing was executed.
