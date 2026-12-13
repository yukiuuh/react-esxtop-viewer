//! In-place encoder for the viewer's column-major blocks.
//! Keep the tag values and tie breaking in sync with columnCodec.ts.
const CONSTANT: u32 = 1;
const DICTIONARY: u32 = 2;
const RAW: u32 = 3;
const RUNS: u32 = 4;
const MAX_KEYS: usize = u8::MAX as usize;
const MAX_ROWS: usize = u16::MAX as usize;

#[inline]
fn same(a: u64, b: u64) -> bool {
    a == b || (f64::from_bits(a).is_nan() && f64::from_bits(b).is_nan())
}

// Every column can fall back to raw bytes. Prove that constants alone
// cover the index before overwriting anything. Stop as soon as they do.
fn covers_index(values: &[f64], flags: &[u8], height: usize, stride: usize) -> bool {
    let mut saved = 0;
    for (c, &flag) in flags.iter().enumerate() {
        if flag == 0 {
            saved += height * 8;
        } else {
            let col = &values[c * stride..][..height];
            if col[1..].iter().all(|x| x.to_bits() == col[0].to_bits()) {
                saved += (height - 1) * 8;
            }
        }
        if saved > flags.len() * 4 {
            return true;
        }
    }
    false
}

#[inline]
fn read(column: &[u8], row: usize) -> u64 {
    u64::from_le_bytes(column[row * 8..][..8].try_into().unwrap())
}

fn assign_codes(column: &[u8], codes: &mut [u8], keys: &mut [u64; MAX_KEYS]) -> (usize, usize) {
    // Assign IDs in first-seen order. Consecutive equal values reuse
    // their ID without probing the hash table.
    let mut slots = [0u8; 512];
    let mut count = 0usize;
    let mut runs = 0usize;
    let mut previous = 0u64;
    let mut id = 0u8;
    for (r, code) in codes.iter_mut().enumerate() {
        let key = read(column, r);
        if r == 0 || !same(key, previous) {
            previous = key;
            runs += 1;
            let hash = if f64::from_bits(key).is_nan() {
                0
            } else {
                (key ^ (key >> 32)) as u32
            };
            let mut slot = (hash.wrapping_mul(0x9e3779b1) >> 23) as usize;
            while slots[slot] != 0 && !same(keys[slots[slot] as usize - 1], key) {
                slot = (slot + 1) & 511;
            }
            if slots[slot] == 0 {
                if count == MAX_KEYS {
                    // The dictionary overflowed. Runs can still be cheaper
                    // than raw doubles, but no more lookups are necessary.
                    for i in r + 1..codes.len() {
                        let next = read(column, i);
                        runs += usize::from(!same(previous, next));
                        previous = next;
                    }
                    return (MAX_KEYS + 1, runs);
                }
                keys[count] = key;
                count += 1;
                slots[slot] = count as u8;
            }
            id = slots[slot] - 1;
        }
        *code = id;
    }
    (count, runs)
}

fn write_length(data: &mut [u8], offset: &mut usize, width: usize, value: usize) {
    data[*offset..*offset + width].copy_from_slice(&(value as u16).to_le_bytes()[..width]);
    *offset += width;
}

pub fn pack(
    values: &mut [f64],
    flags: &[u8],
    height: usize,
    stride: usize,
    index: &mut Vec<u32>,
    constants_only: bool,
) -> Option<usize> {
    if !(2..=MAX_ROWS).contains(&height)
        || height > stride
        || flags.len() * height * 8 >= 1 << 29
        || !covers_index(values, flags, height, stride)
    {
        return None;
    }
    index.resize(flags.len(), 0);
    let mut keys = [0u64; MAX_KEYS];
    let mut codes = vec![0u8; height];
    let mut overflow = Vec::new();
    let run_width = if height <= u8::MAX as usize { 1 } else { 2 };
    let mut offset = 0;
    // Each encoding is at most as long as the source column, so the
    // write cursor can never reach an unread column. The current column
    // is saved as IDs or, for runs with >255 keys, in one temporary column.
    let bytes = std::mem::size_of_val(values);
    // SAFETY: the slice is exclusively borrowed for this call. Every f64
    // bit pattern is valid, and we access its storage only as bytes below.
    let data = unsafe { std::slice::from_raw_parts_mut(values.as_mut_ptr().cast::<u8>(), bytes) };
    for (c, entry) in index.iter_mut().enumerate() {
        if flags[c] == 0 {
            *entry = 0;
            continue;
        }
        let start = c * stride * 8;
        debug_assert!(offset <= start);
        let column = &data[start..start + height * 8];
        let first = read(column, 0);
        let mut row = 1;
        while row < height && same(first, read(column, row)) {
            row += 1;
        }
        let base = (offset as u32) << 3;
        if row == height {
            *entry = base | CONSTANT;
            data[offset..offset + 8].copy_from_slice(&first.to_le_bytes());
            offset += 8;
            continue;
        }

        let raw_bytes = height * 8;
        if constants_only {
            *entry = base | RAW;
            data.copy_within(start..start + raw_bytes, offset);
            offset += raw_bytes;
            continue;
        }
        let (count, runs) = assign_codes(column, &mut codes, &mut keys);
        let bits = usize::BITS - (count - 1).leading_zeros();
        let dict_bytes = if count > MAX_KEYS {
            usize::MAX
        } else {
            1 + count * 8 + (height * bits as usize).div_ceil(8)
        };
        let run_bytes = run_width + runs * (run_width + 8);

        if raw_bytes <= dict_bytes.min(run_bytes) {
            *entry = base | RAW;
            data.copy_within(start..start + raw_bytes, offset);
            offset += raw_bytes;
        } else if run_bytes <= dict_bytes {
            if count > MAX_KEYS {
                overflow.clear();
                overflow.extend_from_slice(column);
            }
            let value = |r: usize| {
                if count > MAX_KEYS {
                    read(&overflow, r)
                } else {
                    keys[codes[r] as usize]
                }
            };
            *entry = base | RUNS;
            write_length(data, &mut offset, run_width, runs);
            let mut from = 0;
            for r in row..=height {
                if r < height && same(value(r), value(from)) {
                    continue;
                }
                write_length(data, &mut offset, run_width, r - from);
                data[offset..offset + 8].copy_from_slice(&value(from).to_le_bytes());
                offset += 8;
                from = r;
            }
        } else {
            *entry = base | DICTIONARY;
            data[offset] = count as u8;
            offset += 1;
            for key in &keys[..count] {
                data[offset..offset + 8].copy_from_slice(&key.to_le_bytes());
                offset += 8;
            }
            let mut word = 0u32;
            let mut pending = 0;
            for &code in &codes {
                word |= (code as u32) << pending;
                pending += bits;
                if pending >= 8 {
                    data[offset] = word as u8;
                    word >>= 8;
                    pending -= 8;
                    offset += 1;
                }
            }
            if pending > 0 {
                data[offset] = word as u8;
                offset += 1;
            }
        }
    }
    Some(offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declines_without_changing_data_if_the_index_may_not_fit() {
        let mut values = [0., 1., 2., 3., 4., 5., 6., 7.];
        let original = values;
        let mut index = Vec::new();
        assert_eq!(pack(&mut values, &[1; 4], 2, 2, &mut index, false), None);
        assert_eq!(values, original);
        assert!(index.is_empty());
        assert_eq!(
            pack(&mut [], &[0], MAX_ROWS + 1, MAX_ROWS + 1, &mut index, false),
            None
        );
    }

    #[test]
    fn reuses_space_saved_by_nonzero_constants_without_clobbering_later_columns() {
        let mut values = [3., 3., 3., 42., 1., 2., 3., 42., -0., -0., -0., 42.];
        let mut index = Vec::new();
        let size = pack(&mut values, &[1, 1, 1], 3, 4, &mut index, false);
        assert_eq!(size, Some(40));
        assert_eq!(index, [CONSTANT, 8 << 3 | RAW, 32 << 3 | CONSTANT]);
        assert_eq!(&values[..4], &[3., 1., 2., 3.]);
        assert_eq!(values[4].to_bits(), (-0.0_f64).to_bits());
    }

    #[test]
    fn encodes_long_runs_after_the_dictionary_overflows_at_maximum_height() {
        let mut values = vec![0.; 3 * MAX_ROWS];
        for row in 0..MAX_ROWS {
            values[MAX_ROWS + row] = (row / 128 + 1) as f64;
            values[2 * MAX_ROWS + row] = (row + 1) as f64;
        }
        let mut index = Vec::new();
        let size = pack(
            &mut values,
            &[0, 1, 1],
            MAX_ROWS,
            MAX_ROWS,
            &mut index,
            false,
        );
        let runs = MAX_ROWS.div_ceil(128);
        let raw_start = 2 + runs * 10;
        assert_eq!(size, Some(raw_start + MAX_ROWS * 8));
        assert_eq!(index, [0, RUNS, (raw_start as u32) << 3 | RAW]);
        let bytes: Vec<u8> = values
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect();
        assert_eq!(&bytes[..2], &(runs as u16).to_le_bytes());
        for (i, run) in bytes[2..raw_start].chunks_exact(10).enumerate() {
            let length = 128.min(MAX_ROWS - i * 128);
            assert_eq!(&run[..2], &(length as u16).to_le_bytes());
            assert_eq!(&run[2..], &((i + 1) as f64).to_le_bytes());
        }
        for row in 0..MAX_ROWS {
            assert_eq!(read(&bytes[raw_start..], row), ((row + 1) as f64).to_bits());
        }
    }

    #[test]
    fn keeps_signed_zeros_distinct_and_collapses_nan_payloads() {
        let mut keys = [0; MAX_KEYS];
        let mut codes = [0; 6];
        let bytes = [
            0.0_f64,
            -0.,
            f64::NAN,
            f64::from_bits(0x7ff8000000000001),
            -0.,
            0.,
        ]
        .map(f64::to_le_bytes);
        assert_eq!(
            assign_codes(bytes.as_flattened(), &mut codes, &mut keys),
            (3, 5)
        );
        assert_eq!(codes, [0, 1, 2, 2, 1, 0]);
    }
}
