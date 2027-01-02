// Pure-Rust BGRA -> NV12 (BT.709 studio range) converter: fallback for software H.264 encoding on GPUs/drivers
// that have neither ID3D11VideoDevice nor DXGI_FORMAT_NV12 render target support.
// Matches shade.rs's BT.709 studio-range equations exactly:
//   Y = 16  + ( 0.2126*R + 0.7152*G + 0.0722*B) * 219/255
//   U = 128 + (-0.1146*R - 0.3854*G + 0.5000*B) * 224/255
//   V = 128 + ( 0.5000*R - 0.4542*G - 0.0458*B) * 224/255

/// Converts a top-down BGRA image (`width`×`height`, both even, row stride `pitch` >= `width * 4`)
/// into a tightly packed NV12 buffer (`width * height * 3 / 2` bytes).
pub fn bgra_to_nv12(bgra: &[u8], pitch: usize, width: u32, height: u32) -> Vec<u8> {
    let w = (width as usize) & !1;
    let h = (height as usize) & !1;
    let mut out = vec![0u8; w * h * 3 / 2];
    if w == 0 || h == 0 || pitch < w * 4 || bgra.len() < pitch * h {
        return out;
    }

    let (y_plane, uv_plane) = out.split_at_mut(w * h);

    // Fixed-point scale = 65536 (16 fractional bits):
    //   Y:  0.2126 * 219/255 * 65536 = 11965
    //       0.7152 * 219/255 * 65536 = 40254
    //       0.0722 * 219/255 * 65536 =  4064
    //   U: -0.1146 * 224/255 * 65536 = -6597
    //      -0.3854 * 224/255 * 65536 = -22186
    //       0.5000 * 224/255 * 65536 =  28784
    //   V:  0.5000 * 224/255 * 65536 =  28784
    //      -0.4542 * 224/255 * 65536 = -26147
    //      -0.0458 * 224/255 * 65536 =  -2637
    for y in 0..h {
        let src_row = &bgra[y * pitch..y * pitch + w * 4];
        let y_row = &mut y_plane[y * w..(y + 1) * w];
        for x in 0..w {
            let b = src_row[x * 4] as i32;
            let g = src_row[x * 4 + 1] as i32;
            let r = src_row[x * 4 + 2] as i32;
            let luma = 16 + ((11965 * r + 40254 * g + 4064 * b + 32768) >> 16);
            y_row[x] = luma.clamp(16, 235) as u8;
        }
    }

    for cy in 0..(h / 2) {
        let r0 = &bgra[(cy * 2) * pitch..(cy * 2) * pitch + w * 4];
        let r1 = &bgra[(cy * 2 + 1) * pitch..(cy * 2 + 1) * pitch + w * 4];
        let uv_row = &mut uv_plane[cy * w..(cy + 1) * w];
        for cx in 0..(w / 2) {
            let o0 = cx * 8;
            let o1 = o0 + 4;
            let b = (r0[o0] as i32 + r0[o1] as i32 + r1[o0] as i32 + r1[o1] as i32 + 2) >> 2;
            let g = (r0[o0 + 1] as i32 + r0[o1 + 1] as i32 + r1[o0 + 1] as i32 + r1[o1 + 1] as i32 + 2) >> 2;
            let r = (r0[o0 + 2] as i32 + r0[o1 + 2] as i32 + r1[o0 + 2] as i32 + r1[o1 + 2] as i32 + 2) >> 2;
            let u = 128 + ((-6597 * r - 22186 * g + 28784 * b + 32768) >> 16);
            let v = 128 + ((28784 * r - 26147 * g - 2637 * b + 32768) >> 16);
            uv_row[cx * 2] = u.clamp(16, 240) as u8;
            uv_row[cx * 2 + 1] = v.clamp(16, 240) as u8;
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expected_y(r: u8, g: u8, b: u8) -> f32 {
        16.0 + (0.2126 * r as f32 + 0.7152 * g as f32 + 0.0722 * b as f32) * 219.0 / 255.0
    }

    fn expected_uv(r: u8, g: u8, b: u8) -> (f32, f32) {
        let (r, g, b) = (r as f32, g as f32, b as f32);
        (
            128.0 + (-0.1146 * r - 0.3854 * g + 0.5 * b) * 224.0 / 255.0,
            128.0 + (0.5 * r - 0.4542 * g - 0.0458 * b) * 224.0 / 255.0,
        )
    }

    #[test]
    fn matches_bt709_studio_range_with_padded_pitch() {
        let cases = [
            (0u8, 0u8, 0u8),
            (255, 255, 255),
            (255, 0, 0),
            (0, 255, 0),
            (0, 0, 255),
            (123, 45, 210),
        ];
        let (w, h, pitch) = (4u32, 4u32, 24usize);
        for (r, g, b) in cases {
            let mut bgra = vec![0xAAu8; pitch * h as usize];
            for y in 0..h as usize {
                for x in 0..w as usize {
                    let o = y * pitch + x * 4;
                    bgra[o..o + 4].copy_from_slice(&[b, g, r, 255]);
                }
            }
            let nv12 = bgra_to_nv12(&bgra, pitch, w, h);
            assert_eq!(nv12.len(), (w * h * 3 / 2) as usize);
            let want_y = expected_y(r, g, b);
            let (want_u, want_v) = expected_uv(r, g, b);
            for &y in &nv12[..(w * h) as usize] {
                assert!((y as f32 - want_y).abs() <= 1.0, "rgb=({r},{g},{b}) got Y={y} want {want_y}");
            }
            for chunk in nv12[(w * h) as usize..].chunks_exact(2) {
                assert!((chunk[0] as f32 - want_u).abs() <= 1.0, "rgb=({r},{g},{b}) got U={} want {want_u}", chunk[0]);
                assert!((chunk[1] as f32 - want_v).abs() <= 1.0, "rgb=({r},{g},{b}) got V={} want {want_v}", chunk[1]);
            }
        }
    }
}
