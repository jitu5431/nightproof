# No valid test exists: this change does not alter behaviour, so nothing can fail after it.
#
# In get_format_args, the preceding guard raises ValueError when len(fname_list) > 1,
# and re.split() always returns at least one element. When the changed line runs,
# fname_list therefore has exactly one element, so fname_list[0] and fname_list[-1]
# are the same object for every input:
#   "{}"     -> [""]        both give "", raising "encountered anonymous positional argument"
#   "{a}"    -> ["a"]       both give "a"
#   "{a.b}"  -> ["a", "b"]  raises "encountered compound format arg" before this line
#   "{a[0]}" -> ["a", "0]"] raises "encountered compound format arg" before this line
#
# base_fname is also only used in the assert; _add_arg receives fname.
#
# This should be recorded as an equivalent mutant and not retried. Any test submitted
# here would pass both before and after the change.
