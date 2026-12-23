from boltons.iterutils import chunk_ranges


def test_chunk_ranges_align_offset_beyond_first_step():
    result = list(chunk_ranges(input_offset=10, input_size=10, chunk_size=5, overlap_size=1, align=True))
    assert result == [(10, 13), (12, 17), (16, 20)]
