// 32x32 dirty-tile pixel diffing, even-dimension fitting, BGRA crop + bilinear scaling,
// BGRA -> I420 (YUV420p) conversion, and software cursor alpha-blending (for JPEG views).

pub const DIRTY_TILE: usize = 32;

/// Compare two BGRA frames of `width x height` in 32x32 tiles.
/// Returns `true` if any pixel differs or buffer sizes do not match.
pub fn has_dirty_tile(prev: &[u8], curr: &[u8], width: usize, height: usize) -> bool {
    let expected = width.saturating_mul(height).saturating_mul(4);
    if prev.len() != expected || curr.len() != expected {
        return true;
    }
    let stride = width * 4;
    let mut ty = 0;
    while ty < height {
        let th = DIRTY_TILE.min(height - ty);
        let mut tx = 0;
        while tx < width {
            let tw = DIRTY_TILE.min(width - tx);
            let row_bytes = tw * 4;
            for dy in 0..th {
                let off = (ty + dy) * stride + tx * 4;
                if prev[off..off + row_bytes] != curr[off..off + row_bytes] {
                    return true;
                }
            }
            tx += DIRTY_TILE;
        }
        ty += DIRTY_TILE;
    }
    false
}

/// Fit `src_w x src_h` inside `max_w x max_h` without upscaling, rounded down to even dimensions (>= 2).
pub fn fitted_size(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    let sw = src_w.max(2) as f64;
    let sh = src_h.max(2) as f64;
    let mw = max_w.max(2) as f64;
    let mh = max_h.max(2) as f64;
    let scale = (mw / sw).min(mh / sh).min(1.0);
    let w = (((sw * scale).floor() as u32) & !1).max(2);
    let h = (((sh * scale).floor() as u32) & !1).max(2);
    (w, h)
}

/// Returns true when crop+scale is an exact 1:1 full-frame identity AND `src_len` matches
/// `src_w * src_h * 4`, allowing callers to read `src` directly without copying or risking OOB
/// reads if the capture backend shrank the display mid-stream.
pub fn is_identity_crop_scale(
    src_len: usize,
    src_w: u32,
    src_h: u32,
    crop: (u32, u32, u32, u32),
    dst_w: u32,
    dst_h: u32,
) -> bool {
    let (cx, cy, cw, ch) = crop;
    let Some(expected) = (src_w as usize)
        .checked_mul(src_h as usize)
        .and_then(|n| n.checked_mul(4))
    else {
        return false;
    };
    cx == 0
        && cy == 0
        && cw == src_w
        && ch == src_h
        && dst_w == src_w
        && dst_h == src_h
        && src_w > 0
        && src_h > 0
        && src_len == expected
}

/// Crop `crop = (cx, cy, cw, ch)` from `src` (`src_w x src_h` BGRA) and bilinearly scale into `dst_w x dst_h` BGRA.
pub fn crop_scale_bgra(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    crop: (u32, u32, u32, u32),
    dst_w: u32,
    dst_h: u32,
    dst: &mut Vec<u8>,
) {
    let (cx, cy, cw, ch) = crop;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let sw = src_w as usize;
    dst.resize(dw * dh * 4, 0);

    if cw == 0 || ch == 0 || dw == 0 || dh == 0 || src_w == 0 || src_h == 0 {
        return;
    }
    let Some(expected_src) = sw.checked_mul(src_h as usize).and_then(|n| n.checked_mul(4)) else {
        return;
    };
    if src.len() < expected_src {
        return;
    }

    // Fast path: full-frame 1:1 copy.
    if cx == 0 && cy == 0 && cw == src_w && ch == src_h && dst_w == src_w && dst_h == src_h {
        let len = dw * dh * 4;
        if src.len() >= len {
            dst[..len].copy_from_slice(&src[..len]);
        }
        return;
    }

    // Fast path: cropped 1:1 row copy.
    if cw == dst_w && ch == dst_h {
        let src_stride = sw * 4;
        let dst_stride = dw * 4;
        let cx_b = (cx as usize) * 4;
        for y in 0..dh {
            let sy = (cy as usize + y).min(src_h as usize - 1);
            let s_off = sy * src_stride + cx_b;
            let d_off = y * dst_stride;
            if s_off + dst_stride <= src.len() {
                dst[d_off..d_off + dst_stride].copy_from_slice(&src[s_off..s_off + dst_stride]);
            }
        }
        return;
    }

    // Bilinear scaling using 16.16 fixed-point coordinates.
    let x_step = ((cw as u64) << 16) / (dst_w as u64);
    let y_step = ((ch as u64) << 16) / (dst_h as u64);
    let max_sx = (cx + cw - 1).min(src_w - 1) as usize;
    let max_sy = (cy + ch - 1).min(src_h - 1) as usize;
    let src_stride = sw * 4;

    for dy in 0..dh {
        let sy_fp = ((cy as u64) << 16) + (dy as u64) * y_step;
        let sy0 = (sy_fp >> 16) as usize;
        let sy1 = (sy0 + 1).min(max_sy);
        let fy = (sy_fp & 0xffff) as u32;
        let iy = 65536 - fy;
        let row0 = sy0.min(max_sy) * src_stride;
        let row1 = sy1 * src_stride;
        let dst_row = dy * dw * 4;

        for dx in 0..dw {
            let sx_fp = ((cx as u64) << 16) + (dx as u64) * x_step;
            let sx0 = ((sx_fp >> 16) as usize).min(max_sx);
            let sx1 = (sx0 + 1).min(max_sx);
            let fx = (sx_fp & 0xffff) as u32;
            let ix = 65536 - fx;

            let p00 = row0 + sx0 * 4;
            let p10 = row0 + sx1 * 4;
            let p01 = row1 + sx0 * 4;
            let p11 = row1 + sx1 * 4;

            let w00 = ((ix as u64 * iy as u64) >> 16) as u32;
            let w10 = ((fx as u64 * iy as u64) >> 16) as u32;
            let w01 = ((ix as u64 * fy as u64) >> 16) as u32;
            let w11 = ((fx as u64 * fy as u64) >> 16) as u32;

            let out = dst_row + dx * 4;
            for c in 0..3 {
                let v = (src[p00 + c] as u32 * w00
                    + src[p10 + c] as u32 * w10
                    + src[p01 + c] as u32 * w01
                    + src[p11 + c] as u32 * w11
                    + 32768)
                    >> 16;
                dst[out + c] = v.min(255) as u8;
            }
            dst[out + 3] = 255;
        }
    }
}

/// Convert BGRA8 (`width x height`, even dimensions) into planar I420 (BT.709 studio range,
/// matching Windows/macOS encoders). Uses runtime AVX2/SSE2 SIMD on `x86_64` with scalar fallback.
pub fn bgra_to_i420(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut Vec<u8>,
    u_plane: &mut Vec<u8>,
    v_plane: &mut Vec<u8>,
) {
    let cw = width / 2;
    let ch = height / 2;
    y_plane.resize(width * height, 16);
    u_plane.resize(cw * ch, 128);
    v_plane.resize(cw * ch, 128);
    if width == 0 || height == 0 || bgra.len() < width * height * 4 {
        return;
    }

    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            unsafe {
                bgra_to_i420_avx2(bgra, width, height, y_plane, u_plane, v_plane);
            }
            return;
        }
        unsafe {
            bgra_to_i420_sse2(bgra, width, height, y_plane, u_plane, v_plane);
        }
        return;
    }

    #[cfg(not(target_arch = "x86_64"))]
    bgra_to_i420_scalar(bgra, width, height, y_plane, u_plane, v_plane);
}

/// Convert BGRA8 (`width x height`, even dimensions) into semi-planar NV12 (BT.709 studio range,
/// strictly aligned with `bgra_to_i420`). Uses runtime AVX2/SSE2 SIMD on `x86_64` with scalar fallback.
pub fn bgra_to_nv12(bgra: &[u8], width: usize, height: usize, nv12: &mut Vec<u8>) {
    let y_len = width * height;
    let cw = width / 2;
    let ch = height / 2;
    let uv_len = cw * ch * 2;
    nv12.resize(y_len + uv_len, 128);
    if width == 0 || height == 0 || bgra.len() < y_len * 4 {
        return;
    }
    let (y_plane, uv_plane) = nv12.split_at_mut(y_len);

    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            unsafe {
                bgra_to_nv12_avx2(bgra, width, height, y_plane, uv_plane);
            }
            return;
        }
        unsafe {
            bgra_to_nv12_sse2(bgra, width, height, y_plane, uv_plane);
        }
        return;
    }

    #[cfg(not(target_arch = "x86_64"))]
    bgra_to_nv12_scalar(bgra, width, height, y_plane, uv_plane);
}

#[inline]
fn bgra_to_y_row_scalar(bgra_row: &[u8], y_row: &mut [u8], start_col: usize, width: usize) {
    for col in start_col..width {
        let p = col * 4;
        let b = bgra_row[p] as i32;
        let g = bgra_row[p + 1] as i32;
        let r = bgra_row[p + 2] as i32;
        let y = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
        y_row[col] = y.clamp(0, 255) as u8;
    }
}

#[inline]
fn bgra_uv_pair_scalar(r0: &[u8], r1: &[u8], col: usize) -> (u8, u8) {
    let c0 = col * 8;
    let c1 = c0 + 4;
    let b = (r0[c0] as i32 + r0[c1] as i32 + r1[c0] as i32 + r1[c1] as i32 + 2) >> 2;
    let g = (r0[c0 + 1] as i32 + r0[c1 + 1] as i32 + r1[c0 + 1] as i32 + r1[c1 + 1] as i32 + 2)
        >> 2;
    let r = (r0[c0 + 2] as i32 + r0[c1 + 2] as i32 + r1[c0 + 2] as i32 + r1[c1 + 2] as i32 + 2)
        >> 2;
    let u = ((-26 * r - 86 * g + 112 * b + 128) >> 8) + 128;
    let v = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
    (u.clamp(0, 255) as u8, v.clamp(0, 255) as u8)
}

#[cfg_attr(target_arch = "x86_64", allow(dead_code))]
fn bgra_to_i420_scalar(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    u_plane: &mut [u8],
    v_plane: &mut [u8],
) {
    let stride = width * 4;
    for row in 0..height {
        let src_row = &bgra[row * stride..(row + 1) * stride];
        let y_row = &mut y_plane[row * width..(row + 1) * width];
        bgra_to_y_row_scalar(src_row, y_row, 0, width);
    }

    let cw = width / 2;
    let ch = height / 2;
    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let uv_row = row * cw;
        for col in 0..cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, col);
            u_plane[uv_row + col] = u;
            v_plane[uv_row + col] = v;
        }
    }
}

#[cfg_attr(target_arch = "x86_64", allow(dead_code))]
fn bgra_to_nv12_scalar(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    uv_plane: &mut [u8],
) {
    let stride = width * 4;
    for row in 0..height {
        let src_row = &bgra[row * stride..(row + 1) * stride];
        let y_row = &mut y_plane[row * width..(row + 1) * width];
        bgra_to_y_row_scalar(src_row, y_row, 0, width);
    }

    let cw = width / 2;
    let ch = height / 2;
    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let uv_row = row * cw * 2;
        for col in 0..cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, col);
            uv_plane[uv_row + col * 2] = u;
            uv_plane[uv_row + col * 2 + 1] = v;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_y_avx2(bgra: &[u8], width: usize, height: usize, y_plane: &mut [u8]) {
    use std::arch::x86_64::*;

    let zero = _mm256_setzero_si256();
    let coeffs = _mm256_setr_epi16(
        16, 157, 47, 0, 16, 157, 47, 0, 16, 157, 47, 0, 16, 157, 47, 0,
    );
    let bias128 = _mm256_set1_epi32(128);
    let add16 = _mm256_set1_epi32(16);
    let stride = width * 4;
    let simd_cols = width & !7;

    for row in 0..height {
        let src_row = &bgra[row * stride..(row + 1) * stride];
        let y_row = &mut y_plane[row * width..(row + 1) * width];
        let src_ptr = src_row.as_ptr();
        let dst_ptr = y_row.as_mut_ptr();
        let mut col = 0usize;
        while col < simd_cols {
            let v = unsafe { _mm256_loadu_si256(src_ptr.add(col * 4) as *const __m256i) };
            let lo = _mm256_unpacklo_epi8(v, zero);
            let hi = _mm256_unpackhi_epi8(v, zero);
            let p_lo = _mm256_madd_epi16(lo, coeffs);
            let p_hi = _mm256_madd_epi16(hi, coeffs);
            let sum = _mm256_hadd_epi32(p_lo, p_hi);
            let y32 = _mm256_add_epi32(_mm256_srai_epi32(_mm256_add_epi32(sum, bias128), 8), add16);
            let lo128 = _mm256_castsi256_si128(y32);
            let hi128 = _mm256_extracti128_si256::<1>(y32);
            let y16 = _mm_packs_epi32(lo128, hi128);
            let y8 = _mm_packus_epi16(y16, y16);
            let packed = _mm_cvtsi128_si64(y8) as u64;
            unsafe {
                std::ptr::write_unaligned(dst_ptr.add(col) as *mut u64, packed);
            }
            col += 8;
        }
        if simd_cols < width {
            bgra_to_y_row_scalar(src_row, y_row, simd_cols, width);
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_i420_avx2(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    u_plane: &mut [u8],
    v_plane: &mut [u8],
) {
    use std::arch::x86_64::*;

    unsafe {
        bgra_to_y_avx2(bgra, width, height, y_plane);
    }

    let zero = _mm256_setzero_si256();
    let two16 = _mm256_set1_epi16(2);
    let u_coeffs = _mm256_setr_epi16(
        112, -86, -26, 0, 112, -86, -26, 0, 112, -86, -26, 0, 112, -86, -26, 0,
    );
    let v_coeffs = _mm256_setr_epi16(
        -10, -102, 112, 0, -10, -102, 112, 0, -10, -102, 112, 0, -10, -102, 112, 0,
    );
    let bias128 = _mm256_set1_epi32(128);

    let stride = width * 4;
    let cw = width / 2;
    let ch = height / 2;
    let simd_cw = cw & !3;

    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let r0_ptr = r0.as_ptr();
        let r1_ptr = r1.as_ptr();
        let uv_off = row * cw;
        let mut col = 0usize;
        while col < simd_cw {
            let (a, b) = unsafe {
                (
                    _mm256_loadu_si256(r0_ptr.add(col * 8) as *const __m256i),
                    _mm256_loadu_si256(r1_ptr.add(col * 8) as *const __m256i),
                )
            };
            let s_lo = _mm256_add_epi16(_mm256_unpacklo_epi8(a, zero), _mm256_unpacklo_epi8(b, zero));
            let s_hi = _mm256_add_epi16(_mm256_unpackhi_epi8(a, zero), _mm256_unpackhi_epi8(b, zero));
            let sum_lo = _mm256_add_epi16(s_lo, _mm256_shuffle_epi32::<0x4E>(s_lo));
            let sum_hi = _mm256_add_epi16(s_hi, _mm256_shuffle_epi32::<0x4E>(s_hi));
            let pairs = _mm256_unpacklo_epi64(sum_lo, sum_hi);
            let avg = _mm256_srli_epi16::<2>(_mm256_add_epi16(pairs, two16));

            let u_m = _mm256_madd_epi16(avg, u_coeffs);
            let v_m = _mm256_madd_epi16(avg, v_coeffs);
            let uv_sum = _mm256_hadd_epi32(u_m, v_m);
            let uv32 = _mm256_add_epi32(_mm256_srai_epi32(_mm256_add_epi32(uv_sum, bias128), 8), bias128);
            let lo128 = _mm256_castsi256_si128(uv32);
            let hi128 = _mm256_extracti128_si256::<1>(uv32);
            let uv16 = _mm_packs_epi32(lo128, hi128);
            let uv8 = _mm_packus_epi16(uv16, uv16);
            let bytes = (_mm_cvtsi128_si64(uv8) as u64).to_le_bytes();
            let dst = uv_off + col;
            u_plane[dst] = bytes[0];
            u_plane[dst + 1] = bytes[1];
            u_plane[dst + 2] = bytes[4];
            u_plane[dst + 3] = bytes[5];
            v_plane[dst] = bytes[2];
            v_plane[dst + 1] = bytes[3];
            v_plane[dst + 2] = bytes[6];
            v_plane[dst + 3] = bytes[7];
            col += 4;
        }
        for c in simd_cw..cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, c);
            u_plane[uv_off + c] = u;
            v_plane[uv_off + c] = v;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_nv12_avx2(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    uv_plane: &mut [u8],
) {
    use std::arch::x86_64::*;

    unsafe {
        bgra_to_y_avx2(bgra, width, height, y_plane);
    }

    let zero = _mm256_setzero_si256();
    let two16 = _mm256_set1_epi16(2);
    let u_coeffs = _mm256_setr_epi16(
        112, -86, -26, 0, 112, -86, -26, 0, 112, -86, -26, 0, 112, -86, -26, 0,
    );
    let v_coeffs = _mm256_setr_epi16(
        -10, -102, 112, 0, -10, -102, 112, 0, -10, -102, 112, 0, -10, -102, 112, 0,
    );
    let bias128 = _mm256_set1_epi32(128);

    let stride = width * 4;
    let cw = width / 2;
    let ch = height / 2;
    let simd_cw = cw & !3;

    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let r0_ptr = r0.as_ptr();
        let r1_ptr = r1.as_ptr();
        let uv_off = row * cw * 2;
        let mut col = 0usize;
        while col < simd_cw {
            let (a, b) = unsafe {
                (
                    _mm256_loadu_si256(r0_ptr.add(col * 8) as *const __m256i),
                    _mm256_loadu_si256(r1_ptr.add(col * 8) as *const __m256i),
                )
            };
            let s_lo = _mm256_add_epi16(_mm256_unpacklo_epi8(a, zero), _mm256_unpacklo_epi8(b, zero));
            let s_hi = _mm256_add_epi16(_mm256_unpackhi_epi8(a, zero), _mm256_unpackhi_epi8(b, zero));
            let sum_lo = _mm256_add_epi16(s_lo, _mm256_shuffle_epi32::<0x4E>(s_lo));
            let sum_hi = _mm256_add_epi16(s_hi, _mm256_shuffle_epi32::<0x4E>(s_hi));
            let pairs = _mm256_unpacklo_epi64(sum_lo, sum_hi);
            let avg = _mm256_srli_epi16::<2>(_mm256_add_epi16(pairs, two16));

            let u_m = _mm256_madd_epi16(avg, u_coeffs);
            let v_m = _mm256_madd_epi16(avg, v_coeffs);
            let uv_sum = _mm256_hadd_epi32(u_m, v_m);
            let uv32 = _mm256_add_epi32(_mm256_srai_epi32(_mm256_add_epi32(uv_sum, bias128), 8), bias128);
            let lo128 = _mm256_castsi256_si128(uv32);
            let hi128 = _mm256_extracti128_si256::<1>(uv32);
            let uv16 = _mm_packs_epi32(lo128, hi128);
            let uv8 = _mm_packus_epi16(uv16, uv16);
            let bytes = (_mm_cvtsi128_si64(uv8) as u64).to_le_bytes();
            let dst = uv_off + col * 2;
            uv_plane[dst] = bytes[0];
            uv_plane[dst + 1] = bytes[2];
            uv_plane[dst + 2] = bytes[1];
            uv_plane[dst + 3] = bytes[3];
            uv_plane[dst + 4] = bytes[4];
            uv_plane[dst + 5] = bytes[6];
            uv_plane[dst + 6] = bytes[5];
            uv_plane[dst + 7] = bytes[7];
            col += 4;
        }
        for c in simd_cw..cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, c);
            uv_plane[uv_off + c * 2] = u;
            uv_plane[uv_off + c * 2 + 1] = v;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn bgra_to_y_sse2(bgra: &[u8], width: usize, height: usize, y_plane: &mut [u8]) {
    use std::arch::x86_64::*;

    let zero = _mm_setzero_si128();
    let coeffs = _mm_setr_epi16(16, 157, 47, 0, 16, 157, 47, 0);
    let bias128 = _mm_set1_epi32(128);
    let add16 = _mm_set1_epi32(16);
    let stride = width * 4;
    let simd_cols = width & !3;

    for row in 0..height {
        let src_row = &bgra[row * stride..(row + 1) * stride];
        let y_row = &mut y_plane[row * width..(row + 1) * width];
        let src_ptr = src_row.as_ptr();
        let dst_ptr = y_row.as_mut_ptr();
        let mut col = 0usize;
        while col < simd_cols {
            let v = unsafe { _mm_loadu_si128(src_ptr.add(col * 4) as *const __m128i) };
            let lo = _mm_unpacklo_epi8(v, zero);
            let hi = _mm_unpackhi_epi8(v, zero);
            let p_lo = _mm_madd_epi16(lo, coeffs); // [B0+G0, R0, B1+G1, R1]
            let p_hi = _mm_madd_epi16(hi, coeffs); // [B2+G2, R2, B3+G3, R3]
            // Pure SSE2 horizontal pair-sum: evens = [p_lo[0], p_lo[2], p_hi[0], p_hi[2]],
            // odds = [p_lo[1], p_lo[3], p_hi[1], p_hi[3]].
            let evens = _mm_castps_si128(_mm_shuffle_ps::<0x88>(
                _mm_castsi128_ps(p_lo),
                _mm_castsi128_ps(p_hi),
            ));
            let odds = _mm_castps_si128(_mm_shuffle_ps::<0xDD>(
                _mm_castsi128_ps(p_lo),
                _mm_castsi128_ps(p_hi),
            ));
            let sum = _mm_add_epi32(evens, odds);
            let y32 = _mm_add_epi32(_mm_srai_epi32(_mm_add_epi32(sum, bias128), 8), add16);
            let y16 = _mm_packs_epi32(y32, y32);
            let y8 = _mm_packus_epi16(y16, y16);
            let packed = _mm_cvtsi128_si32(y8) as u32;
            unsafe {
                std::ptr::write_unaligned(dst_ptr.add(col) as *mut u32, packed);
            }
            col += 4;
        }
        if simd_cols < width {
            bgra_to_y_row_scalar(src_row, y_row, simd_cols, width);
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn bgra_to_i420_sse2(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    u_plane: &mut [u8],
    v_plane: &mut [u8],
) {
    use std::arch::x86_64::*;

    unsafe {
        bgra_to_y_sse2(bgra, width, height, y_plane);
    }

    let zero = _mm_setzero_si128();
    let two16 = _mm_set1_epi16(2);
    let u_coeffs = _mm_setr_epi16(112, -86, -26, 0, 112, -86, -26, 0);
    let v_coeffs = _mm_setr_epi16(-10, -102, 112, 0, -10, -102, 112, 0);
    let bias128 = _mm_set1_epi32(128);

    let stride = width * 4;
    let cw = width / 2;
    let ch = height / 2;
    let simd_cw = cw & !1;

    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let r0_ptr = r0.as_ptr();
        let r1_ptr = r1.as_ptr();
        let uv_off = row * cw;
        let mut col = 0usize;
        while col < simd_cw {
            let (a, b) = unsafe {
                (
                    _mm_loadu_si128(r0_ptr.add(col * 8) as *const __m128i),
                    _mm_loadu_si128(r1_ptr.add(col * 8) as *const __m128i),
                )
            };
            let s_lo = _mm_add_epi16(_mm_unpacklo_epi8(a, zero), _mm_unpacklo_epi8(b, zero));
            let s_hi = _mm_add_epi16(_mm_unpackhi_epi8(a, zero), _mm_unpackhi_epi8(b, zero));
            let sum_lo = _mm_add_epi16(s_lo, _mm_shuffle_epi32::<0x4E>(s_lo));
            let sum_hi = _mm_add_epi16(s_hi, _mm_shuffle_epi32::<0x4E>(s_hi));
            let pairs = _mm_unpacklo_epi64(sum_lo, sum_hi);
            let avg = _mm_srli_epi16::<2>(_mm_add_epi16(pairs, two16));

            let u_m = _mm_madd_epi16(avg, u_coeffs);
            let v_m = _mm_madd_epi16(avg, v_coeffs);
            let evens = _mm_castps_si128(_mm_shuffle_ps::<0x88>(
                _mm_castsi128_ps(u_m),
                _mm_castsi128_ps(v_m),
            ));
            let odds = _mm_castps_si128(_mm_shuffle_ps::<0xDD>(
                _mm_castsi128_ps(u_m),
                _mm_castsi128_ps(v_m),
            ));
            let uv_sum = _mm_add_epi32(evens, odds); // [u0, u1, v0, v1]
            let uv32 = _mm_add_epi32(_mm_srai_epi32(_mm_add_epi32(uv_sum, bias128), 8), bias128);
            let uv16 = _mm_packs_epi32(uv32, uv32);
            let uv8 = _mm_packus_epi16(uv16, uv16);
            let bytes = (_mm_cvtsi128_si32(uv8) as u32).to_le_bytes();
            let dst = uv_off + col;
            u_plane[dst] = bytes[0];
            u_plane[dst + 1] = bytes[1];
            v_plane[dst] = bytes[2];
            v_plane[dst + 1] = bytes[3];
            col += 2;
        }
        if simd_cw < cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, simd_cw);
            u_plane[uv_off + simd_cw] = u;
            v_plane[uv_off + simd_cw] = v;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn bgra_to_nv12_sse2(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_plane: &mut [u8],
    uv_plane: &mut [u8],
) {
    use std::arch::x86_64::*;

    unsafe {
        bgra_to_y_sse2(bgra, width, height, y_plane);
    }

    let zero = _mm_setzero_si128();
    let two16 = _mm_set1_epi16(2);
    let u_coeffs = _mm_setr_epi16(112, -86, -26, 0, 112, -86, -26, 0);
    let v_coeffs = _mm_setr_epi16(-10, -102, 112, 0, -10, -102, 112, 0);
    let bias128 = _mm_set1_epi32(128);

    let stride = width * 4;
    let cw = width / 2;
    let ch = height / 2;
    let simd_cw = cw & !1;

    for row in 0..ch {
        let r0 = &bgra[(row * 2) * stride..(row * 2 + 1) * stride];
        let r1 = &bgra[(row * 2 + 1) * stride..(row * 2 + 2) * stride];
        let r0_ptr = r0.as_ptr();
        let r1_ptr = r1.as_ptr();
        let uv_off = row * cw * 2;
        let mut col = 0usize;
        while col < simd_cw {
            let (a, b) = unsafe {
                (
                    _mm_loadu_si128(r0_ptr.add(col * 8) as *const __m128i),
                    _mm_loadu_si128(r1_ptr.add(col * 8) as *const __m128i),
                )
            };
            let s_lo = _mm_add_epi16(_mm_unpacklo_epi8(a, zero), _mm_unpacklo_epi8(b, zero));
            let s_hi = _mm_add_epi16(_mm_unpackhi_epi8(a, zero), _mm_unpackhi_epi8(b, zero));
            let sum_lo = _mm_add_epi16(s_lo, _mm_shuffle_epi32::<0x4E>(s_lo));
            let sum_hi = _mm_add_epi16(s_hi, _mm_shuffle_epi32::<0x4E>(s_hi));
            let pairs = _mm_unpacklo_epi64(sum_lo, sum_hi);
            let avg = _mm_srli_epi16::<2>(_mm_add_epi16(pairs, two16));

            let u_m = _mm_madd_epi16(avg, u_coeffs);
            let v_m = _mm_madd_epi16(avg, v_coeffs);
            let evens = _mm_castps_si128(_mm_shuffle_ps::<0x88>(
                _mm_castsi128_ps(u_m),
                _mm_castsi128_ps(v_m),
            ));
            let odds = _mm_castps_si128(_mm_shuffle_ps::<0xDD>(
                _mm_castsi128_ps(u_m),
                _mm_castsi128_ps(v_m),
            ));
            let uv_sum = _mm_add_epi32(evens, odds); // [u0, u1, v0, v1]
            let uv32 = _mm_add_epi32(_mm_srai_epi32(_mm_add_epi32(uv_sum, bias128), 8), bias128);
            let uv16 = _mm_packs_epi32(uv32, uv32);
            let uv8 = _mm_packus_epi16(uv16, uv16);
            let bytes = (_mm_cvtsi128_si32(uv8) as u32).to_le_bytes();
            let dst = uv_off + col * 2;
            uv_plane[dst] = bytes[0];
            uv_plane[dst + 1] = bytes[2];
            uv_plane[dst + 2] = bytes[1];
            uv_plane[dst + 3] = bytes[3];
            col += 2;
        }
        if simd_cw < cw {
            let (u, v) = bgra_uv_pair_scalar(r0, r1, simd_cw);
            uv_plane[uv_off + simd_cw * 2] = u;
            uv_plane[uv_off + simd_cw * 2 + 1] = v;
        }
    }
}

/// Alpha-blend a straight RGBA8 cursor onto a BGRA8 frame (used only for JPEG views).
pub fn blend_cursor_bgra(
    bgra: &mut [u8],
    width: u32,
    height: u32,
    cursor_rgba: &[u8],
    cw: u32,
    ch: u32,
    cx: i32,
    cy: i32,
) {
    let w = width as i32;
    let h = height as i32;
    for dy in 0..ch as i32 {
        let py = cy + dy;
        if py < 0 || py >= h {
            continue;
        }
        for dx in 0..cw as i32 {
            let px = cx + dx;
            if px < 0 || px >= w {
                continue;
            }
            let c_off = ((dy as u32 * cw + dx as u32) * 4) as usize;
            if c_off + 4 > cursor_rgba.len() {
                continue;
            }
            let a = cursor_rgba[c_off + 3] as u32;
            if a == 0 {
                continue;
            }
            let d_off = ((py as u32 * width + px as u32) * 4) as usize;
            if d_off + 4 > bgra.len() {
                continue;
            }
            let sr = cursor_rgba[c_off] as u32;
            let sg = cursor_rgba[c_off + 1] as u32;
            let sb = cursor_rgba[c_off + 2] as u32;
            if a == 255 {
                bgra[d_off] = sb as u8;
                bgra[d_off + 1] = sg as u8;
                bgra[d_off + 2] = sr as u8;
            } else {
                let ia = 255 - a;
                bgra[d_off] = ((sb * a + bgra[d_off] as u32 * ia + 127) / 255) as u8;
                bgra[d_off + 1] = ((sg * a + bgra[d_off + 1] as u32 * ia + 127) / 255) as u8;
                bgra[d_off + 2] = ((sr * a + bgra[d_off + 2] as u32 * ia + 127) / 255) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirty_tile_detects_single_pixel_change() {
        let w = 64;
        let h = 48;
        let a = vec![10u8; w * h * 4];
        let mut b = a.clone();
        assert!(!has_dirty_tile(&a, &b, w, h));
        // Change one pixel in the bottom-right tile.
        b[(47 * w + 63) * 4] = 11;
        assert!(has_dirty_tile(&a, &b, w, h));
        // Mismatched lengths always count as dirty.
        assert!(has_dirty_tile(&a[..4], &b, w, h));
    }

    #[test]
    fn fitted_size_even_and_no_upscale() {
        assert_eq!(fitted_size(1920, 1080, 1280, 720), (1280, 720));
        assert_eq!(fitted_size(1280, 720, 3840, 2160), (1280, 720));
        assert_eq!(fitted_size(1001, 999, 501, 501), (500, 498));
        assert_eq!(fitted_size(10, 10, 1, 1), (2, 2));
    }

    #[test]
    fn crop_scale_and_i420_and_cursor_blend() {
        let mut src = vec![0u8; 8 * 8 * 4];
        for px in src.chunks_exact_mut(4) {
            px.copy_from_slice(&[20, 100, 200, 255]); // B=20, G=100, R=200
        }
        let mut dst = Vec::new();
        crop_scale_bgra(&src, 8, 8, (0, 0, 8, 8), 4, 4, &mut dst);
        assert_eq!(dst.len(), 4 * 4 * 4);
        assert_eq!(&dst[..4], &[20, 100, 200, 255]);

        // Blend an opaque green cursor at (1, 1).
        let cursor = [0u8, 255, 0, 255];
        blend_cursor_bgra(&mut dst, 4, 4, &cursor, 1, 1, 1, 1);
        let off = (4 + 1) * 4;
        assert_eq!(&dst[off..off + 3], &[0, 255, 0]);

        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
        bgra_to_i420(&dst, 4, 4, &mut y, &mut u, &mut v);
        assert_eq!(y.len(), 16);
        assert_eq!(u.len(), 4);
        assert_eq!(v.len(), 4);
    }

    #[test]
    fn jpeg_cursor_blend_in_scratch_does_not_pollute_prev_diff() {
        let prev = vec![42u8; 32 * 32 * 4];
        let curr = prev.clone();
        let mut jpeg_scratch = curr.clone();
        let cursor = [255u8, 0, 0, 255];
        blend_cursor_bgra(&mut jpeg_scratch, 32, 32, &cursor, 1, 1, 10, 10);
        // Scratch buffer has the cursor composited, while cursor-free diff remains clean.
        assert!(has_dirty_tile(&prev, &jpeg_scratch, 32, 32));
        assert!(!has_dirty_tile(&prev, &curr, 32, 32));
    }

    #[test]
    fn bt709_studio_range_coefficients_and_identity_passthrough() {
        let full_1080p = 1920 * 1080 * 4;
        assert!(is_identity_crop_scale(full_1080p, 1920, 1080, (0, 0, 1920, 1080), 1920, 1080));
        assert!(!is_identity_crop_scale(full_1080p, 1920, 1080, (0, 0, 1920, 1080), 1280, 720));
        assert!(!is_identity_crop_scale(full_1080p, 1920, 1080, (10, 0, 1910, 1080), 1910, 1080));
        // Wayland shrink regression: buffer smaller than cached dimensions must reject 1:1 passthrough.
        let shrunk_720p = 1280 * 720 * 4;
        assert!(!is_identity_crop_scale(shrunk_720p, 1920, 1080, (0, 0, 1920, 1080), 1920, 1080));
        // Fallback crop_scale_bgra must also never panic on a short source buffer.
        let mut dst = Vec::new();
        crop_scale_bgra(&vec![0u8; 64], 1920, 1080, (0, 0, 1920, 1080), 640, 360, &mut dst);
        assert_eq!(dst.len(), 640 * 360 * 4);

        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
        // Pure green (B=0, G=255, R=0): BT.709 Y = ((157*255+128)>>8)+16 = 172 (vs BT.601's 145).
        let green = [0u8, 255, 0, 255].repeat(4);
        bgra_to_i420(&green, 2, 2, &mut y, &mut u, &mut v);
        assert_eq!(y[0], 172);
        assert_eq!(u[0], 42);
        assert_eq!(v[0], 26);

        // Pure black, white, and neutral gray map to exact studio range with neutral chroma (128, 128).
        for (rgb, want_y) in [(0u8, 16u8), (128, 126), (255, 235)] {
            let gray = [rgb, rgb, rgb, 255].repeat(4);
            bgra_to_i420(&gray, 2, 2, &mut y, &mut u, &mut v);
            assert_eq!(y[0], want_y);
            assert_eq!((u[0], v[0]), (128, 128));
        }
    }

    #[test]
    fn screen_linux_1080p_identity_and_bt709_microbench() {
        let (w, h) = (1920usize, 1080usize);
        let src = vec![120u8; w * h * 4];
        let mut dst = Vec::new();
        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());

        let t_copy = std::time::Instant::now();
        for _ in 0..20 {
            crop_scale_bgra(&src, w as u32, h as u32, (0, 0, w as u32, h as u32), w as u32, h as u32, &mut dst);
            bgra_to_i420(&dst, w, h, &mut y, &mut u, &mut v);
        }
        let with_copy_us = t_copy.elapsed().as_micros();

        let t_direct = std::time::Instant::now();
        for _ in 0..20 {
            assert!(is_identity_crop_scale(src.len(), w as u32, h as u32, (0, 0, w as u32, h as u32), w as u32, h as u32));
            bgra_to_i420(&src, w, h, &mut y, &mut u, &mut v);
        }
        let direct_us = t_direct.elapsed().as_micros();
        eprintln!(
            "SCREEN_LINUX_1080P_BENCH (20 frames): copy+i420={with_copy_us}us ({:.2}ms/f) | direct_1to1+i420={direct_us}us ({:.2}ms/f)",
            with_copy_us as f64 / 20_000.0,
            direct_us as f64 / 20_000.0,
        );
        assert_eq!(y.len(), w * h);
    }

    #[test]
    fn simd_i420_and_nv12_match_scalar_within_1_lsb() {
        for (w, h) in [(2usize, 2usize), (6, 4), (14, 6), (16, 8), (18, 10), (34, 18), (64, 32)] {
            let mut bgra = vec![0u8; w * h * 4];
            for (i, px) in bgra.chunks_exact_mut(4).enumerate() {
                px[0] = ((i * 37 + 11) & 0xff) as u8;
                px[1] = ((i * 73 + 53) & 0xff) as u8;
                px[2] = ((i * 131 + 19) & 0xff) as u8;
                px[3] = 255;
            }

            let mut sy = vec![0u8; w * h];
            let mut su = vec![0u8; (w / 2) * (h / 2)];
            let mut sv = vec![0u8; (w / 2) * (h / 2)];
            bgra_to_i420_scalar(&bgra, w, h, &mut sy, &mut su, &mut sv);

            let mut snv_y = vec![0u8; w * h];
            let mut snv_uv = vec![0u8; (w / 2) * (h / 2) * 2];
            bgra_to_nv12_scalar(&bgra, w, h, &mut snv_y, &mut snv_uv);

            // Scalar NV12 must match scalar I420 identically.
            assert_eq!(snv_y, sy);
            for i in 0..su.len() {
                assert_eq!(snv_uv[i * 2], su[i]);
                assert_eq!(snv_uv[i * 2 + 1], sv[i]);
            }

            // Dispatched bgra_to_i420 and bgra_to_nv12 must match scalar within <= 1 LSB.
            let (mut dy, mut du, mut dv) = (Vec::new(), Vec::new(), Vec::new());
            bgra_to_i420(&bgra, w, h, &mut dy, &mut du, &mut dv);
            for (a, b) in dy.iter().zip(&sy) {
                assert!((*a as i32 - *b as i32).abs() <= 1, "i420 Y mismatch {w}x{h}");
            }
            for (a, b) in du.iter().zip(&su) {
                assert!((*a as i32 - *b as i32).abs() <= 1, "i420 U mismatch {w}x{h}");
            }
            for (a, b) in dv.iter().zip(&sv) {
                assert!((*a as i32 - *b as i32).abs() <= 1, "i420 V mismatch {w}x{h}");
            }

            let mut dnv12 = Vec::new();
            bgra_to_nv12(&bgra, w, h, &mut dnv12);
            assert_eq!(dnv12.len(), w * h + (w / 2) * (h / 2) * 2);
            for (a, b) in dnv12[..w * h].iter().zip(&snv_y) {
                assert!((*a as i32 - *b as i32).abs() <= 1, "nv12 Y mismatch {w}x{h}");
            }
            for (a, b) in dnv12[w * h..].iter().zip(&snv_uv) {
                assert!((*a as i32 - *b as i32).abs() <= 1, "nv12 UV mismatch {w}x{h}");
            }

            #[cfg(target_arch = "x86_64")]
            {
                let mut sse_y = vec![0u8; w * h];
                let mut sse_u = vec![0u8; (w / 2) * (h / 2)];
                let mut sse_v = vec![0u8; (w / 2) * (h / 2)];
                unsafe {
                    bgra_to_i420_sse2(&bgra, w, h, &mut sse_y, &mut sse_u, &mut sse_v);
                }
                assert_eq!(sse_y, sy);
                assert_eq!(sse_u, su);
                assert_eq!(sse_v, sv);

                let mut sse_nv_y = vec![0u8; w * h];
                let mut sse_nv_uv = vec![0u8; (w / 2) * (h / 2) * 2];
                unsafe {
                    bgra_to_nv12_sse2(&bgra, w, h, &mut sse_nv_y, &mut sse_nv_uv);
                }
                assert_eq!(sse_nv_y, snv_y);
                assert_eq!(sse_nv_uv, snv_uv);
            }
        }
    }

    #[test]
    fn screen_linux_1080p_simd_vs_scalar_bench() {
        let (w, h) = (1920usize, 1080usize);
        let mut src = vec![0u8; w * h * 4];
        for (i, px) in src.chunks_exact_mut(4).enumerate() {
            px[0] = (i & 0xff) as u8;
            px[1] = ((i >> 3) & 0xff) as u8;
            px[2] = ((i >> 6) & 0xff) as u8;
            px[3] = 255;
        }
        let mut y = vec![0u8; w * h];
        let mut u = vec![0u8; (w / 2) * (h / 2)];
        let mut v = vec![0u8; (w / 2) * (h / 2)];
        let mut nv12 = vec![0u8; w * h * 3 / 2];

        let t0 = std::time::Instant::now();
        for _ in 0..20 {
            bgra_to_i420_scalar(&src, w, h, &mut y, &mut u, &mut v);
        }
        let scalar_i420_ms = t0.elapsed().as_secs_f64() * 1000.0 / 20.0;

        let t1 = std::time::Instant::now();
        for _ in 0..20 {
            bgra_to_i420(&src, w, h, &mut y, &mut u, &mut v);
        }
        let simd_i420_ms = t1.elapsed().as_secs_f64() * 1000.0 / 20.0;

        let t2 = std::time::Instant::now();
        for _ in 0..20 {
            let (ny, nuv) = nv12.split_at_mut(w * h);
            bgra_to_nv12_scalar(&src, w, h, ny, nuv);
        }
        let scalar_nv12_ms = t2.elapsed().as_secs_f64() * 1000.0 / 20.0;

        let t3 = std::time::Instant::now();
        for _ in 0..20 {
            bgra_to_nv12(&src, w, h, &mut nv12);
        }
        let simd_nv12_ms = t3.elapsed().as_secs_f64() * 1000.0 / 20.0;

        eprintln!(
            "SCREEN_LINUX_1080P_SIMD_BENCH (20 frames): I420 scalar={scalar_i420_ms:.2}ms/f -> simd={simd_i420_ms:.2}ms/f | NV12 scalar={scalar_nv12_ms:.2}ms/f -> simd={simd_nv12_ms:.2}ms/f"
        );
    }
}
