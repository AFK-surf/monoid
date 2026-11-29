package dev.mbui;

/**
 * Pure Java helpers for the MBRAWPRE premultiplied RGBA8888 binary wire format.
 * Kept free of Android SDK dependencies so it can be compiled and tested directly on any JVM.
 */
final class RawPremul {
    static final int HEADER_BYTES = 16;
    static final int MAX_DIM = 16384;

    private RawPremul() {}

    static boolean isRawPremul(byte[] data) {
        return data != null && data.length >= 8
                && data[0] == 'M' && data[1] == 'B' && data[2] == 'R' && data[3] == 'A'
                && data[4] == 'W' && data[5] == 'P' && data[6] == 'R' && data[7] == 'E';
    }

    static int[] parseRawPremulHeader(byte[] data) {
        if (!isRawPremul(data) || data.length < HEADER_BYTES) return null;
        long w = (data[8] & 0xFFL) | ((data[9] & 0xFFL) << 8)
                | ((data[10] & 0xFFL) << 16) | ((data[11] & 0xFFL) << 24);
        long h = (data[12] & 0xFFL) | ((data[13] & 0xFFL) << 8)
                | ((data[14] & 0xFFL) << 16) | ((data[15] & 0xFFL) << 24);
        if (w <= 0 || h <= 0 || w > MAX_DIM || h > MAX_DIM) return null;
        if (w * h * 4L != (long) (data.length - HEADER_BYTES)) return null;
        return new int[]{(int) w, (int) h};
    }

    static int[] targetSize(int w, int h, int maxPx) {
        if (maxPx <= 0 || (w <= maxPx && h <= maxPx)) return new int[]{w, h};
        double k = (double) maxPx / (double) Math.max(w, h);
        int tw = Math.max(1, Math.min(maxPx, (int) Math.round(w * k)));
        int th = Math.max(1, Math.min(maxPx, (int) Math.round(h * k)));
        return new int[]{tw, th};
    }

    /**
     * Exact box / area averaging premultiplied RGBA8888 downscaler matching native raw_premul.h.
     * Prevents aliasing and vanishing 1px lines at >2x downscale ratios while clamping rgb <= a.
     */
    static byte[] downscale(byte[] src, int srcOffset, int sw, int sh, int dw, int dh) {
        byte[] out = new byte[dw * dh * 4];
        double sxScale = (double) sw / (double) dw;
        double syScale = (double) sh / (double) dh;
        if (dw <= sw && dh <= sh) {
            for (int y = 0; y < dh; y++) {
                double sy0 = (double) y * syScale;
                double sy1 = Math.min((double) sh, y + 1 == dh ? (double) sh : (double) (y + 1) * syScale);
                int iy0 = Math.max(0, Math.min(sh - 1, (int) sy0));
                int iy1 = (int) sy1;
                if ((double) iy1 >= sy1) iy1--;
                if (iy1 < iy0) iy1 = iy0;
                if (iy1 >= sh) iy1 = sh - 1;
                int dstRow = y * dw * 4;
                for (int x = 0; x < dw; x++) {
                    double sx0 = (double) x * sxScale;
                    double sx1 = Math.min((double) sw, x + 1 == dw ? (double) sw : (double) (x + 1) * sxScale);
                    int ix0 = Math.max(0, Math.min(sw - 1, (int) sx0));
                    int ix1 = (int) sx1;
                    if ((double) ix1 >= sx1) ix1--;
                    if (ix1 < ix0) ix1 = ix0;
                    if (ix1 >= sw) ix1 = sw - 1;
                    double wx0 = Math.max(0.0, ix0 == ix1 ? (sx1 - sx0) : ((double) (ix0 + 1) - sx0));
                    double wx1 = Math.max(0.0, ix0 == ix1 ? 0.0 : (sx1 - (double) ix1));
                    double sr = 0.0, sg = 0.0, sb = 0.0, sa = 0.0, swTotal = 0.0;
                    for (int iy = iy0; iy <= iy1; iy++) {
                        double wy = Math.min((double) (iy + 1), sy1) - Math.max((double) iy, sy0);
                        if (wy <= 0.0) continue;
                        int row = srcOffset + iy * sw * 4;
                        int p0 = row + ix0 * 4;
                        double rr = (src[p0] & 0xFF) * wx0;
                        double rg = (src[p0 + 1] & 0xFF) * wx0;
                        double rb = (src[p0 + 2] & 0xFF) * wx0;
                        double ra = (src[p0 + 3] & 0xFF) * wx0;
                        double rw = wx0;
                        if (ix0 + 1 < ix1) {
                            int ir = 0, ig = 0, ib = 0, ia = 0;
                            for (int ix = ix0 + 1; ix < ix1; ix++) {
                                int p = row + ix * 4;
                                ir += src[p] & 0xFF;
                                ig += src[p + 1] & 0xFF;
                                ib += src[p + 2] & 0xFF;
                                ia += src[p + 3] & 0xFF;
                            }
                            rr += ir;
                            rg += ig;
                            rb += ib;
                            ra += ia;
                            rw += (ix1 - ix0 - 1);
                        }
                        if (ix1 > ix0) {
                            int p1 = row + ix1 * 4;
                            rr += (src[p1] & 0xFF) * wx1;
                            rg += (src[p1 + 1] & 0xFF) * wx1;
                            rb += (src[p1 + 2] & 0xFF) * wx1;
                            ra += (src[p1 + 3] & 0xFF) * wx1;
                            rw += wx1;
                        }
                        sr += rr * wy;
                        sg += rg * wy;
                        sb += rb * wy;
                        sa += ra * wy;
                        swTotal += rw * wy;
                    }
                    double inv = swTotal > 0.0 ? (1.0 / swTotal) : 0.0;
                    int a = (int) (sa * inv + 0.5);
                    if (a < 0) a = 0;
                    else if (a > 255) a = 255;
                    int r = (int) (sr * inv + 0.5);
                    int g = (int) (sg * inv + 0.5);
                    int b = (int) (sb * inv + 0.5);
                    if (r < 0) r = 0; else if (r > a) r = a;
                    if (g < 0) g = 0; else if (g > a) g = a;
                    if (b < 0) b = 0; else if (b > a) b = a;
                    int dst = dstRow + x * 4;
                    out[dst] = (byte) r;
                    out[dst + 1] = (byte) g;
                    out[dst + 2] = (byte) b;
                    out[dst + 3] = (byte) a;
                }
            }
            return out;
        }
        for (int y = 0; y < dh; y++) {
            double fy = (y + 0.5) * syScale - 0.5;
            int y0 = fy < 0.0 ? 0 : Math.min(sh - 1, (int) Math.floor(fy));
            int y1 = Math.min(sh - 1, y0 + 1);
            double wy = (fy < 0.0 || fy >= sh - 1) ? 0.0 : (fy - y0);
            double wy0 = 1.0 - wy;
            int row0 = srcOffset + y0 * sw * 4;
            int row1 = srcOffset + y1 * sw * 4;
            int dstRow = y * dw * 4;
            for (int x = 0; x < dw; x++) {
                double fx = (x + 0.5) * sxScale - 0.5;
                int x0 = fx < 0.0 ? 0 : Math.min(sw - 1, (int) Math.floor(fx));
                int x1 = Math.min(sw - 1, x0 + 1);
                double wx = (fx < 0.0 || fx >= sw - 1) ? 0.0 : (fx - x0);
                double wx0 = 1.0 - wx;
                int p00 = row0 + x0 * 4, p10 = row0 + x1 * 4;
                int p01 = row1 + x0 * 4, p11 = row1 + x1 * 4;
                double w00 = wx0 * wy0, w10 = wx * wy0, w01 = wx0 * wy, w11 = wx * wy;
                int a = (int) Math.round((src[p00 + 3] & 0xFF) * w00 + (src[p10 + 3] & 0xFF) * w10
                        + (src[p01 + 3] & 0xFF) * w01 + (src[p11 + 3] & 0xFF) * w11);
                if (a < 0) a = 0;
                else if (a > 255) a = 255;
                int dst = dstRow + x * 4;
                for (int c = 0; c < 3; c++) {
                    int v = (int) Math.round((src[p00 + c] & 0xFF) * w00 + (src[p10 + c] & 0xFF) * w10
                            + (src[p01 + c] & 0xFF) * w01 + (src[p11 + c] & 0xFF) * w11);
                    if (v < 0) v = 0;
                    else if (v > a) v = a;
                    out[dst + c] = (byte) v;
                }
                out[dst + 3] = (byte) a;
            }
        }
        return out;
    }
}
