# No valid test exists: this change is an equivalent mutant, so no test is provided.
#
# "> 0" and ">= 0" differ only when len(self) == len(strids) == 0, i.e. an empty _ymd.
#   Current source: no branch matches, so resolve_ymd returns (None, None, None).
#   Changed source: _resolve_from_stridxs({}) passes its assertion (0 == 0), builds
#   out = {}, and returns (out.get('y'), out.get('m'), out.get('d')),
#   which is also (None, None, None).
#
# Neither path raises or mutates state, and yearfirst/dayfirst are not used in either.
# No assertion on results can therefore pass on the current source and fail after the
# change. Only checking whether the private _resolve_from_stridxs method is called could
# tell them apart. That tests an implementation detail, not documented behaviour, and it
# breaks the rules on private names and helpers.
#
# Recommended action: mark this mutant as equivalent and exclude it from the campaign.
