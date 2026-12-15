//! Numeric row kernel for the viewer's esxtop CSV dialect.
//! Keep the first row's width. Later short rows get NaNs and extra cells are ignored.

#[cfg(any(target_arch = "wasm32", test))]
mod encode;

// Up to 15 decimal digits and 10^0 through 10^22 are exactly representable
// as doubles. A single multiply or divide then rounds the result only once.
const MAX_DIGITS: usize = 15;
const POW10: [f64; 23] = [
    1., 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16,
    1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
];

#[inline]
fn digits(bytes: &[u8], mut pos: usize, mut value: i64) -> (i64, usize) {
    while let Some(&digit @ b'0'..=b'9') = bytes.get(pos) {
        value = value * 10 + i64::from(digit - b'0');
        pos += 1;
    }
    (value, pos)
}

fn exponent(bytes: &[u8], mut pos: usize) -> Option<(i32, usize)> {
    let sign = *bytes.get(pos)?;
    pos += usize::from(sign == b'-' || sign == b'+');
    let start = pos;
    let mut value = 0;
    while let Some(&digit @ b'0'..=b'9') = bytes.get(pos) {
        value = value * 10 + i32::from(digit - b'0');
        // Fractional digits can offset a positive exponent.
        if value > (POW10.len() - 1 + MAX_DIGITS) as i32 {
            return None;
        }
        pos += 1;
    }
    (pos > start).then_some((if sign == b'-' { -value } else { value }, pos))
}

// Read the sign, digits, optional point and exponent in order. Never infer
// the next field's format from this one. Uncommon or inexact cases use
// parseFloat on the original field, including its prefix and whitespace.
#[inline]
fn decimal(rest: &[u8]) -> Option<(f64, usize)> {
    let quoted = rest.first() == Some(&b'"');
    let start = usize::from(quoted);
    let sign = *rest.get(start)?;
    let first = start + usize::from(sign == b'-' || sign == b'+');
    // Allow a quote, sign and point. Even a bare integer with too many
    // digits must fit in the i64 before we switch to parseFloat.
    let bounded = &rest[..rest.len().min(MAX_DIGITS + 3)];
    let (mut mantissa, mut pos) = digits(bounded, first, 0);
    let mut count = pos - first;
    let mut fraction = 0;
    if rest.get(pos) == Some(&b'.') {
        let point = pos + 1;
        (mantissa, pos) = digits(bounded, point, mantissa);
        fraction = pos - point;
        count += fraction;
    }
    if count > MAX_DIGITS {
        return None;
    }

    let mut scale = fraction as i32;
    if matches!(rest.get(pos), Some(b'e' | b'E')) {
        let (exp, next) = exponent(rest, pos + 1)?;
        scale -= exp;
        pos = next;
    }
    if quoted {
        if rest.get(pos) != Some(&b'"') {
            return None;
        }
        pos += 1;
    }
    let consumed = match rest.get(pos) {
        Some(b',') => pos + 1,
        None => pos,
        _ => return None,
    };
    if count == 0 {
        return Some((f64::NAN, consumed));
    }
    let factor = *POW10.get(scale.unsigned_abs() as usize)?;
    let value = mantissa as f64;
    let value = if scale < 0 {
        value * factor
    } else {
        value / factor
    };
    Some((if sign == b'-' { -value } else { value }, consumed))
}

fn parse_row(
    line: &[u8],
    output: &mut [f64],
    active: &mut [u8],
    stride: usize,
    fallback: impl Fn(&[u8]) -> f64,
) -> usize {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    let timestamp_len = line.iter().position(|&b| b == b',').unwrap_or(line.len());
    let mut rest = line.get(timestamp_len + 1..).unwrap_or_default();
    // Each row starts one double after the previous row. Stepping by the
    // block capacity puts each metric in a contiguous column as we parse.
    debug_assert_eq!(output.iter().step_by(stride).len(), active.len());
    for (slot, flag) in output.iter_mut().step_by(stride).zip(active) {
        // A literal +0 cannot activate a column. Check the entire cell,
        // including the comma, and overwrite any previous block's value.
        if rest.get(1) == Some(&b'0') {
            if let Some(tail) = rest
                .strip_prefix(b"\"0\",")
                .or_else(|| rest.strip_prefix(b"\"0.00\","))
            {
                *slot = 0.;
                rest = tail;
                continue;
            }
        }
        if let Some((value, consumed)) = decimal(rest) {
            *slot = value;
            rest = &rest[consumed..];
        } else {
            let len = rest.iter().position(|&b| b == b',').unwrap_or(rest.len());
            *slot = if len == 0 {
                f64::NAN
            } else {
                fallback(&rest[..len])
            };
            rest = rest.get(len + 1..).unwrap_or_default();
        }
        // Only the +0 bit pattern can be omitted from a fresh output range.
        if slot.to_bits() != 0 {
            *flag = 1;
        }
    }
    timestamp_len
}

// Check eight bytes at a time without requiring the browser's SIMD extension.
// After XOR, a zero byte marks LF. A borrow may also flag an adjacent byte,
// but cannot precede the first match in little-endian order.
#[cfg(any(target_arch = "wasm32", test))]
fn find_lf(input: &[u8]) -> usize {
    const ONES: u64 = 0x0101010101010101;

    let matches = |bytes: &[u8]| {
        let word = u64::from_le_bytes(*bytes.first_chunk::<8>().unwrap()) ^ (ONES * 10);
        word.wrapping_sub(ONES) & !word & (ONES << 7)
    };
    // Check four words in parallel. Only locate the exact byte within
    // the first matching group, or within the final short tail.
    const GROUP: usize = 32;
    let mut offset = 0;
    for bytes in input.chunks_exact(GROUP) {
        if matches(bytes) | matches(&bytes[8..]) | matches(&bytes[16..]) | matches(&bytes[24..])
            != 0
        {
            break;
        }
        offset += GROUP;
    }
    let input = &input[offset..];
    let mut chunks = input.chunks_exact(8);
    for (i, bytes) in chunks.by_ref().enumerate() {
        let matches = matches(bytes);
        if matches != 0 {
            return offset + i * 8 + matches.trailing_zeros() as usize / 8;
        }
    }
    let tail = chunks.remainder();
    offset + input.len() - tail.len()
        + tail
            .iter()
            .position(|&byte| byte == b'\n')
            .unwrap_or(tail.len())
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::parse_row;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Scratch {
        input: Vec<u8>,
        values: Vec<f64>,
        active: Vec<u8>,
        index: Vec<u32>,
        stride: usize,
    }

    // JS refreshes typed array views after resizing buffers or packing.
    // Finding a newline or parsing a row cannot grow memory.
    thread_local! {
        static BLOCK: RefCell<Scratch> = RefCell::new(Scratch::default());
    }

    #[link(wasm_import_module = "env")]
    extern "C" {
        fn parse_fallback(ptr: *const u8, len: usize) -> f64;
    }

    #[no_mangle]
    pub extern "C" fn init(bytes: usize, width: usize, rows: usize) -> *mut u8 {
        BLOCK.with_borrow_mut(|block| {
            block.input.resize(bytes, 0);
            block.active.resize(width, 0);
            block.values.resize(width.checked_mul(rows).unwrap(), 0.);
            block.stride = rows;
            block.input.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn reserve_input(bytes: usize) -> *mut u8 {
        BLOCK.with_borrow_mut(|block| {
            block.input.resize(bytes, 0);
            block.input.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn expand_columns(rows: usize) -> *mut u8 {
        BLOCK.with_borrow_mut(|block| {
            let stride = block.stride;
            let width = block.active.len();
            assert!(rows >= stride);
            block.values.resize(width.checked_mul(rows).unwrap(), 0.);
            for c in (1..width).rev() {
                block
                    .values
                    .copy_within(c * stride..(c + 1) * stride, c * rows);
            }
            block.stride = rows;
            block.input.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn pack(height: usize, constants_only: bool) -> i32 {
        BLOCK.with_borrow_mut(|block| {
            super::encode::pack(
                &mut block.values,
                &block.active,
                height,
                block.stride,
                &mut block.index,
                constants_only,
            )
            .map_or(-1, |length| length as i32)
        })
    }

    #[no_mangle]
    pub extern "C" fn index_ptr() -> *const u32 {
        BLOCK.with_borrow(|block| block.index.as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn newline(start: usize, end: usize) -> usize {
        BLOCK.with_borrow(|block| start + super::find_lf(&block.input[start..end]))
    }

    #[no_mangle]
    pub extern "C" fn output_ptr() -> *const f64 {
        BLOCK.with_borrow(|block| block.values.as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn active_ptr() -> *const u8 {
        BLOCK.with_borrow(|block| block.active.as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn parse(offset: usize, len: usize, slot: usize) -> usize {
        BLOCK.with_borrow_mut(|block| {
            if slot == 0 {
                block.active.fill(0);
            }
            assert!(slot < block.stride);
            let start = if block.active.is_empty() { 0 } else { slot };
            parse_row(
                &block.input[offset..offset + len],
                &mut block.values[start..],
                &mut block.active,
                block.stride,
                |cell| {
                    // SAFETY: JS reads this borrowed cell synchronously, without re-entry.
                    unsafe { parse_fallback(cell.as_ptr(), cell.len()) }
                },
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_first_lf_at_every_alignment_including_short_tails() {
        for n in 0..100 {
            let mut bytes = vec![11; n];
            assert_eq!(find_lf(&bytes), n);
            for position in (0..n).rev() {
                bytes[position] = 10;
                assert_eq!(find_lf(&bytes), position);
            }
        }
    }

    #[test]
    fn exact_decimals_and_fallback_boundary() {
        for (value, expected) in [
            ("0", 0.0_f64),
            ("0.00", 0.0),
            ("-0.00", -0.0),
            ("+.2", 0.2),
            ("-456.", -456.0),
            ("0.00000000000001", 1e-14),
            ("999999999999999", 999999999999999.0),
        ] {
            let cell = format!("\"{value}\"");
            assert_eq!(
                decimal(cell.as_bytes()).unwrap().0.to_bits(),
                expected.to_bits()
            );
        }
        for cell in [
            b"\"5678123456789123\"".as_slice(),
            b"\"1e\"",
            b"\" 5\"",
            b"\"4ms\"",
            b"\"-\"x",
        ] {
            assert!(decimal(cell).is_none());
        }
    }

    #[test]
    fn mixed_quoting_preserves_short_values_and_bare_row_end() {
        for raw in [
            "0",
            "-0",
            "7",
            "42",
            ".5",
            "+1.25e-2",
            "1.",
            "-99999999999999.9",
        ] {
            let expected = raw.parse::<f64>().unwrap();
            for suffix in ["", ",2"] {
                let text = format!("{raw}{suffix}");
                let (value, consumed) = decimal(text.as_bytes()).unwrap();
                assert_eq!(value.to_bits(), expected.to_bits());
                assert_eq!(consumed, raw.len() + usize::from(!suffix.is_empty()));
            }
        }
        assert!(decimal(b"99999999999999999999999").is_none());
        let mut row = [0.; 9];
        let mut active = [0; 9];
        let line = b"t,0,\"12\",-0,,\"\",1x,2.75,\"-3\",8\r";
        let timestamp = parse_row(line, &mut row, &mut active, 1, |raw| {
            assert_eq!(raw, b"1x");
            1.
        });
        assert_eq!(timestamp, 1);
        assert_eq!(&row[..2], &[0., 12.]);
        assert_eq!(row[2].to_bits(), (-0_f64).to_bits());
        assert!(row[3].is_nan() && row[4].is_nan());
        assert_eq!(&row[5..], &[1., 2.75, -3., 8.]);
        assert_eq!(active, [0, 1, 1, 1, 1, 1, 1, 1, 1]);
    }

    #[test]
    fn exponent_scales_exact_operands_only_and_consumes_one_cell() {
        for raw in [
            "1e2",
            "1.e0",
            "+.125e-3",
            "-0E+22",
            "0001e-22",
            "-27.1e23",
            "1e00003",
            "0.12345678901234e36",
            "999999999999999e-22",
            ".123456789012345e37",
        ] {
            let input = format!(r#""{raw}","7""#);
            let (number, consumed) = decimal(input.as_bytes()).unwrap();
            assert_eq!(
                number.to_bits(),
                raw.parse::<f64>().unwrap().to_bits(),
                "{raw}"
            );
            assert_eq!(&input[consumed..], r#""7""#);
        }
        for raw in [
            "1e",
            "1e-",
            "1E+1e2",
            "1e23",
            "1e-23",
            ".1e-22",
            "1e400",
            "1.000000000000001e2",
            "12e000000000000000001200",
            "123e2ms",
            "4E-1.0",
        ] {
            assert!(
                decimal(format!(r#""{raw}","8""#).as_bytes()).is_none(),
                "{raw}"
            );
        }
    }

    #[test]
    fn all_decimal_point_positions_keep_the_same_bits_and_boundaries() {
        for sign in ["", "-", "+"] {
            for n in 1..=MAX_DIGITS {
                let digits = &"987654321001234"[..n];
                for point in 0..=n {
                    for exp in -22..=22 {
                        let text = format!("{sign}{}.{}E{exp}", &digits[..point], &digits[point..]);
                        let case = format!(r#""{text}","""#);
                        let parsed = decimal(case.as_bytes());
                        if (exp - (n - point) as i32).abs() > 22 {
                            assert!(parsed.is_none(), "{text}");
                        } else {
                            let (value, used) = parsed.unwrap();
                            assert_eq!(
                                value.to_bits(),
                                text.parse::<f64>().unwrap().to_bits(),
                                "{text}"
                            );
                            assert_eq!(used, text.len() + 3);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn only_complete_positive_zero_cells_can_bypass_conversion() {
        let line = br#""t","0","0.00","0.001","0.00e5","0.00ms","-0.00","+0.000","-0","0""#;
        let mut values = [4.; 9];
        let mut active = [0; 9];
        active[1] = 1;
        parse_row(line, &mut values, &mut active, 1, |raw| {
            assert_eq!(raw, br#""0.00ms""#);
            0.
        });
        for (i, expected) in [0.0f64, 0., 0.001, 0., 0., -0., 0., -0., 0.]
            .iter()
            .enumerate()
        {
            assert_eq!(values[i].to_bits(), expected.to_bits());
        }
        assert_eq!(active, [0, 1, 1, 0, 0, 1, 0, 1, 0]);
    }

    #[test]
    fn format_changes_and_short_rows_preserve_column_offsets() {
        for cell in ["0", "9", "73", "100", "0.00", "12.34", "999.99"] {
            let number = cell.parse::<f64>().unwrap();
            for count in 0..=24 {
                let prefix = format!("\"{cell}\",").repeat(count);
                let line = format!(r#""t",{prefix}"-0.00","12ms","3""#);
                let mut active = vec![0; count + 4];
                let mut output = vec![-1.; active.len() * 3];
                let len = parse_row(line.as_bytes(), &mut output[2..], &mut active, 3, |raw| {
                    assert_eq!(raw, br#""12ms""#);
                    12.
                });
                assert_eq!(len, 3);
                for (i, col) in output.chunks_exact(3).enumerate() {
                    assert_eq!(col[..2], [-1., -1.]);
                    if i == count + 3 {
                        assert!(col[2].is_nan());
                    } else {
                        let expected = if i < count {
                            number
                        } else {
                            [-0., 12., 3.][i - count]
                        };
                        assert_eq!(col[2].to_bits(), expected.to_bits());
                    }
                    assert_eq!(active[i], u8::from(col[2].to_bits() != 0));
                }
                // An over-wide row must stop at the first row's column count.
                if count > 0 {
                    parse_row(
                        line.as_bytes(),
                        &mut output[2..count * 3],
                        &mut active[..count],
                        3,
                        |_| unreachable!(),
                    );
                }
            }
        }
    }

    #[test]
    fn active_flags_accumulate_across_rows_and_distinguish_signed_zero() {
        let mut flags = [0; 6];
        let mut row = [0.; 6];
        parse_row(
            br#""t","0","0.00","-0","0","9.12","0""#,
            &mut row,
            &mut flags,
            1,
            |_| unreachable!(),
        );
        assert_eq!(flags, [0, 0, 1, 0, 1, 0]);
        parse_row(
            br#""u","0.00","5","0","2e0","0""#,
            &mut row,
            &mut flags,
            1,
            |_| 2.,
        );
        assert_eq!(flags, [0, 1, 1, 1, 1, 1]);
        assert!(row[5].is_nan());
    }

    #[test]
    fn delimiter_consumption_and_fallback_do_not_shift_columns() {
        let mut row = [0.; 8];
        let line = br#""time","0.00","0","-0.00","+12345678901234.5","0.001","9999999999999999999999","3.14","7""#;
        parse_row(line, &mut row, &mut [0; 8], 1, |raw| {
            assert_eq!(raw, br#""9999999999999999999999""#);
            42.
        });
        assert_eq!(row, [0., 0., -0., 12345678901234.5, 0.001, 42., 3.14, 7.]);
        assert!(row[2].is_sign_negative());
    }

    #[test]
    fn writes_columns_without_overwriting_other_rows_or_padding() {
        let mut values = [42.; 9];
        let mut active = [0; 3];
        parse_row(
            br#""t","1","0","3""#,
            &mut values,
            &mut active,
            3,
            |_| unreachable!(),
        );
        parse_row(
            br#""u","4","-0""#,
            &mut values[1..],
            &mut active,
            3,
            |_| unreachable!(),
        );
        assert_eq!(values[..7], [1., 4., 42., 0., -0., 42., 3.]);
        assert!(values[4].is_sign_negative());
        assert!(values[7].is_nan());
        assert_eq!(values[8], 42.);
        assert_eq!(active, [1, 1, 1]);
    }

    #[test]
    fn ragged_rows_reset_every_slot() {
        let mut row = [10.; 3];
        assert_eq!(
            parse_row(b"\"t\",\"1\",\"2e2\"\r", &mut row, &mut [0; 3], 1, |s| {
                assert_eq!(s, b"\"2e2\"");
                200.
            }),
            3
        );
        assert_eq!(&row[..2], &[1., 200.]);
        assert!(row[2].is_nan());
        parse_row(
            b",\"3\",\"\",\"-0\",\"99\"",
            &mut row,
            &mut [0; 3],
            1,
            |_| unreachable!(),
        );
        assert_eq!(row[0], 3.);
        assert!(row[1].is_nan());
        assert_eq!(row[2].to_bits(), (-0_f64).to_bits());
    }
}
