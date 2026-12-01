// src/host/win_text.cpp unit tests on Windows:
//   cl.exe -nologo -EHsc -W3 -WX -D_CRT_SECURE_NO_WARNINGS -Isrc/host scripts/win_text_test.cpp \
//     -Foout/text/ -Feout/text/win_text_test.exe \
//     -link dwrite.lib d2d1.lib windowscodecs.lib user32.lib ole32.lib
//   out/text/win_text_test.exe
// Verifies:
// 1. fine_cover_from_sum / fine_downsample_nogrow matches original float rounding for all 0..4080 sums.
// 2. draw_fine with grow <= 0 allocates no float buffers, and with grow > 0 reuses Target::fine_a (no fine_g).
// 3. drawn_ahead never blocks when drawing_mask has the requested phase set; marks skip_mask and worker frees safely.
// 4. mb_host_glyphs_ahead and rasterize preheat only 1 phase on first sight, and enqueue remaining phases only on a 2nd
//    distinct subpixel phase.
#define MB_NO_MOONBIT_H 1
#define MB_WIN_AHEAD_NO_THREADS 1
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

typedef wchar_t *moonbit_string_t;
typedef uint8_t *moonbit_bytes_t;
static int32_t test_bytes_len = 0;
static int32_t test_doubles_len = 0;
static int32_t Moonbit_array_length(moonbit_string_t s) { return s ? (int32_t)wcslen(s) : 0; }
static int32_t Moonbit_array_length(moonbit_bytes_t) { return test_bytes_len; }
static int32_t Moonbit_array_length(double *) { return test_doubles_len; }
static moonbit_string_t moonbit_make_string_raw(int32_t len) {
  return (moonbit_string_t)calloc((size_t)(len > 0 ? len + 1 : 1), sizeof(wchar_t));
}

extern "C" {
int mb_atlas_size = 4096;
void mb_atlas_upload(int, int, int, int, const void *) {}
int mb_render_snapshot(const wchar_t *) { return 0; }
void mb_host_request_frame(void) {}
void mb_app_call(void (*fn)(void *), void *arg) { if (fn) fn(arg); }
}

#include "win_text.cpp"

static int failed = 0;
#define CHECK(c)                                                         \
  do {                                                                   \
    if (!(c)) {                                                          \
      printf("%s:%d: failed: %s\n", __FILE__, __LINE__, #c);             \
      fflush(stdout);                                                    \
      failed = 1;                                                        \
    }                                                                    \
  } while (0)

static void test_fine_math_and_reuse(void) {
  // 1. Exhaustive 0..4080 equivalence between fine_cover_from_sum and original float formula.
  for (int sum = 0; sum <= 255 * FINE * FINE; sum++) {
    uint8_t got = fine_cover_from_sum(sum);
    float fsum = (float)sum / 255.0f;
    int fc = (int)(fsum * (255.0f / (FINE * FINE)) + 0.5f);
    uint8_t want = (uint8_t)(fc > 255 ? 255 : fc);
    CHECK(got == want);
  }

  // 2. fine_downsample_nogrow direct check on synthetic 4x4 fine BGRA blocks for all 0..4080 sums.
  uint8_t src[FINE * FINE * 4];
  uint8_t px[4];
  for (int sum = 0; sum <= 255 * FINE * FINE; sum++) {
    int rem = sum;
    for (int i = 0; i < FINE * FINE; i++) {
      int cover = rem > 255 ? 255 : rem;
      rem -= cover;
      uint8_t g = (uint8_t)(255 - cover);
      src[i * 4 + 0] = g;
      src[i * 4 + 1] = g;
      src[i * 4 + 2] = g;
      src[i * 4 + 3] = 255;
    }
    fine_downsample_nogrow(src, FINE * 4, 1, 1, px);
    uint8_t want = fine_cover_from_sum(sum);
    CHECK(px[0] == want && px[1] == want && px[2] == want && px[3] == want);
  }

  // 3. Real DirectWrite draw_fine with grow == 0 (no float buffers allocated) and grow > 0 (reused buffers).
  init();
  CHECK(dw != NULL && d2d != NULL && wic != NULL);
  if (!dw || !d2d || !wic) return;
  text_scale = 2.0;
  wchar_t sH[] = L"H";
  int k = mb_host_text_key(sH, 16.0, 400, 0);
  CHECK(k >= 0);
  IDWriteTextLayout *l = main_layout_for(k);
  CHECK(l != NULL);
  ClusterBounds cb = {};
  measure_bounds(l, 400, &cb);
  int pw = 24, ph = 32;
  uint8_t *out = (uint8_t *)calloc((size_t)pw * ph, 4);
  CHECK(main_target.fine_a == NULL && main_target.fine_cap == 0);
  CHECK(draw_fine(l, 2.0, cb.x0, cb.y0, 0.0, pw, ph, 0.0, &main_target, out));
  CHECK(main_target.fine_a == NULL && main_target.fine_cap == 0);
  int nonzero = 0;
  for (int i = 0; i < pw * ph; i++) {
    if (out[i * 4 + 3] > 0) nonzero++;
  }
  CHECK(nonzero > 0);

  // Now with grow > 0: allocates once, then reuses the exact same pointer for same/smaller dimensions.
  CHECK(draw_fine(l, 2.0, cb.x0, cb.y0, 0.0, pw, ph, 0.5, &main_target, out));
  float *pa = main_target.fine_a;
  size_t pcap = main_target.fine_cap;
  CHECK(pa != NULL && pcap >= (size_t)(pw * FINE) * (size_t)(ph * FINE));
  CHECK(draw_fine(l, 2.0, cb.x0, cb.y0, 0.0, pw - 2, ph - 2, 0.5, &main_target, out));
  CHECK(main_target.fine_a == pa && main_target.fine_cap == pcap);
  free(out);
}

static void ref_fine_downsample_grow(const uint8_t *src, UINT stride, int pw, int ph, double grow, uint8_t *px) {
  int fw = pw * FINE, fh = ph * FINE;
  size_t need = (size_t)fw * (size_t)fh;
  float *a = (float *)malloc(sizeof(float) * need);
  float *g = (float *)malloc(sizeof(float) * need);
  for (int y = 0; y < fh; y++) {
    const uint8_t *s = src + (size_t)y * stride;
    for (int x = 0; x < fw; x++) a[(size_t)y * fw + x] = (255 - s[x * 4 + 1]) / 255.0f;
  }
  float delta = (float)(2.0 * grow);
  for (int y = 0; y < fh; y++) {
    for (int x = 0; x < fw; x++) {
      size_t i = (size_t)y * fw + x;
      float gx = ((x + 1 < fw ? a[i + 1] : 0.0f) - (x > 0 ? a[i - 1] : 0.0f)) * 0.5f;
      float gy = ((y + 1 < fh ? a[i + fw] : 0.0f) - (y > 0 ? a[i - fw] : 0.0f)) * 0.5f;
      float v = a[i] + delta * sqrtf(gx * gx + gy * gy);
      g[i] = v > 1.0f ? 1.0f : v;
    }
  }
  for (int y = 0; y < ph; y++) {
    for (int x = 0; x < pw; x++) {
      float sum = 0;
      for (int j = 0; j < FINE; j++) {
        const float *row = g + (size_t)(y * FINE + j) * fw + x * FINE;
        for (int k = 0; k < FINE; k++) sum += row[k];
      }
      int c = (int)(sum * (255.0f / (FINE * FINE)) + 0.5f);
      uint8_t *o = px + ((size_t)y * pw + x) * 4;
      o[0] = o[1] = o[2] = o[3] = (uint8_t)(c > 255 ? 255 : c);
    }
  }
  free(a);
  free(g);
}

static void check_fine_grow_pair(const uint8_t *src, UINT stride, int pw, int ph, double grow, float **buf,
                                 size_t *cap) {
  size_t out_bytes = (size_t)pw * (size_t)ph * 4;
  uint8_t *got = (uint8_t *)calloc(out_bytes, 1);
  uint8_t *want = (uint8_t *)calloc(out_bytes, 1);
  CHECK(fine_downsample_grow(src, stride, pw, ph, grow, buf, cap, got));
  ref_fine_downsample_grow(src, stride, pw, ph, grow, want);
  CHECK(memcmp(got, want, out_bytes) == 0);
  free(got);
  free(want);
}

static void test_fine_downsample_grow_bit_exact(void) {
  float *buf = NULL;
  size_t cap = 0;

  // 1. 1x1 cell (4x4 fine) with mixed gray levels.
  {
    uint8_t src[FINE * FINE * 4];
    for (int i = 0; i < FINE * FINE; i++) {
      uint8_t g = (uint8_t)((i * 17) & 0xFF);
      src[i * 4 + 0] = g;
      src[i * 4 + 1] = g;
      src[i * 4 + 2] = g;
      src[i * 4 + 3] = 255;
    }
    check_fine_grow_pair(src, FINE * 4, 1, 1, 0.35, &buf, &cap);
  }

  // 2. All-white (empty) and all-black (solid) 8x8 pixel cells.
  {
    int pw = 8, ph = 8;
    int fw = pw * FINE, fh = ph * FINE;
    UINT stride = (UINT)(fw * 4);
    uint8_t *src = (uint8_t *)malloc((size_t)fh * stride);
    memset(src, 255, (size_t)fh * stride);
    check_fine_grow_pair(src, stride, pw, ph, 0.5, &buf, &cap);
    memset(src, 0, (size_t)fh * stride);
    check_fine_grow_pair(src, stride, pw, ph, 0.5, &buf, &cap);

    // 3. Thin diagonal line (edge pixels with gradients).
    memset(src, 255, (size_t)fh * stride);
    for (int y = 0; y < fh; y++) {
      for (int x = 0; x < fw; x++) {
        int d = x - y;
        if (d < 0) d = -d;
        uint8_t g = d == 0 ? 0 : (d == 1 ? 128 : 255);
        uint8_t *p = src + (size_t)y * stride + (size_t)x * 4;
        p[0] = p[1] = p[2] = g;
        p[3] = 255;
      }
    }
    check_fine_grow_pair(src, stride, pw, ph, 0.45, &buf, &cap);
    free(src);
  }

  // 4. Real DirectWrite Medium (weight=500) CJK, Latin, and punctuation at 1.5x and 2.0x.
  if (dw && d2d && wic) {
    const WCHAR s_cjk[] = {0x4E2D, 0};
    const WCHAR s_lat[] = {L'M', 0};
    const WCHAR s_punc[] = {L'%', 0};
    const WCHAR *samples[3] = {s_cjk, s_lat, s_punc};
    const double scales[2] = {1.5, 2.0};
    int dw_checked = 0;
    for (int si = 0; si < 3; si++) {
      for (int sci = 0; sci < 2; sci++) {
        double sc = scales[sci];
        IDWriteTextLayout *l = make_layout(samples[si], 1, 16.0, 500, 0);
        CHECK(l != NULL);
        if (!l) continue;
        ClusterBounds cb = {};
        measure_bounds(l, 500, &cb);
        int px0 = (int)floor(cb.x0 * sc) - 1, px1 = (int)ceil(cb.x1 * sc) + 1;
        int py0 = (int)floor((cb.y0 - cb.base) * sc) - 1, py1 = (int)ceil((cb.y1 - cb.base) * sc) + 1;
        int pw = px1 - px0, ph = py1 - py0;
        double grow = grown_fine(&cb, 16.0, 500, sc);
        if (grow <= 0.0) grow = 0.35;
        if (pw > 0 && ph > 0 && pw <= RT_SIZE && ph <= RT_SIZE) {
          int fw = pw * FINE, fh = ph * FINE;
          CHECK(fine_ensure(&main_target, sc, fw + 1, fh + 1));
          ID2D1RenderTarget *rt = main_target.fine_rt;
          rt->BeginDraw();
          rt->PushAxisAlignedClip(
              D2D1::RectF(0.0f, 0.0f, (FLOAT)((fw + 1) / (sc * FINE)), (FLOAT)((fh + 1) / (sc * FINE))),
              D2D1_ANTIALIAS_MODE_ALIASED);
          rt->Clear(D2D1::ColorF(1, 1, 1, 1));
          rt->DrawTextLayout(D2D1::Point2F((FLOAT)(-px0 / sc), (FLOAT)-(cb.base + py0 / sc)), l,
                             main_target.fine_black, D2D1_DRAW_TEXT_OPTIONS_NO_SNAP);
          rt->PopAxisAlignedClip();
          CHECK(SUCCEEDED(rt->EndDraw()));
          WICRect r = {0, 0, fw, fh};
          IWICBitmapLock *lock = NULL;
          if (SUCCEEDED(main_target.fine_bitmap->Lock(&r, WICBitmapLockRead, &lock))) {
            UINT stride = 0, bytes = 0;
            BYTE *src = NULL;
            lock->GetStride(&stride);
            lock->GetDataPointer(&bytes, &src);
            check_fine_grow_pair(src, stride, pw, ph, grow, &buf, &cap);
            dw_checked++;
            lock->Release();
          }
        }
        l->Release();
      }
    }
    CHECK(dw_checked == 6);
  }
  free(buf);
}

static void drain_ahead_queues_test(void) {
  for (;;) {
    Ahead *a = NULL;
    bool free_it = false;
    EnterCriticalSection(&ahead_lock);
    if (ahead_paint.n > 0) {
      a = queue_pop(&ahead_paint);
      free_it = ahead_unref(a);
    } else if (ahead_first.n > 0) {
      a = queue_pop(&ahead_first);
      free_it = ahead_unref(a);
    } else if (ahead_rest.n > 0) {
      a = queue_pop(&ahead_rest);
      free_it = ahead_unref(a);
    }
    LeaveCriticalSection(&ahead_lock);
    if (!a) break;
    if (free_it) ahead_free(a);
  }
}

static void test_ahead_single_phase_and_nonblocking(void) {
  ahead_forget();
  text_scale = 2.0;
  wchar_t sA[] = L"A";
  int k1 = mb_host_text_key(sA, 16.0, 400, 0);
  CHECK(k1 >= 0);

  // 1. First mb_host_glyphs_ahead queues ONLY the requested phase (sub = 0), nothing in ahead_rest.
  int32_t keys1[1] = {k1 | (0 << 26)};
  mb_host_glyphs_ahead(keys1, 1);
  CHECK(entries[k1].subs_queued == 0x01);
  Ahead *a1 = k1 < ahead_of_cap ? ahead_of[k1] : NULL;
  CHECK(a1 != NULL);
  if (!a1) return;
  CHECK(a1->want_mask == 0x01);
  CHECK(a1->first_mask == 0x01);
  CHECK(ahead_first.n == 1);
  CHECK(ahead_rest.n == 0);

  // 2. Requesting the same phase again still does NOT enqueue phases 1..3.
  mb_host_glyphs_ahead(keys1, 1);
  CHECK(entries[k1].subs_queued == 0x01);
  CHECK(a1->want_mask == 0x01);
  CHECK(ahead_rest.n == 0);

  // 3. Requesting a 2nd distinct phase (sub = 2) enqueues remaining phases {1, 2, 3}, with sub = 2 in first_mask.
  int32_t keys2[1] = {k1 | (2 << 26)};
  mb_host_glyphs_ahead(keys2, 1);
  CHECK(entries[k1].subs_queued == 0x0F);
  CHECK(a1->want_mask == 0x0F);
  CHECK(a1->first_mask == (uint8_t)((1 << 0) | (1 << 2)));
  CHECK(ahead_first.n == 2);
  CHECK(ahead_rest.n == 1);

  // 4. drawn_ahead when drawing_mask has bit 0 set: MUST return false immediately (no block!), mark skip_mask |= 1.
  EnterCriticalSection(&ahead_lock);
  a1->want_mask &= (uint8_t)~0x01;
  a1->first_mask &= (uint8_t)~0x01;
  a1->drawing_mask |= 0x01;
  LeaveCriticalSection(&ahead_lock);

  Drawn d = {};
  CHECK(!drawn_ahead(k1, 0, &d));
  CHECK(d.px == NULL);
  CHECK(ahead_of[k1] == a1);
  EnterCriticalSection(&ahead_lock);
  CHECK((a1->skip_mask & 0x01) != 0);
  CHECK((a1->drawing_mask & 0x01) != 0);
  LeaveCriticalSection(&ahead_lock);

  // Simulate worker finishing phase 0: must discard and free d.px without setting have_mask.
  Drawn worker_d = {};
  worker_d.pw = 4;
  worker_d.ph = 4;
  worker_d.px = (uint8_t *)malloc(4 * 4 * 4);
  ahead_finish_phase(a1, 0, true, worker_d);
  EnterCriticalSection(&ahead_lock);
  CHECK((a1->drawing_mask & 0x01) == 0);
  CHECK((a1->skip_mask & 0x01) == 0);
  CHECK((a1->have_mask & 0x01) == 0);
  CHECK(a1->drawn[0].px == NULL);
  LeaveCriticalSection(&ahead_lock);

  // 5. rasterize() on a fresh glyph at phase 1: draws phase 1 and does NOT enqueue other phases.
  int rest_before = ahead_rest.n;
  wchar_t sB[] = L"B";
  int k2 = mb_host_text_key(sB, 16.0, 400, 0);
  CHECK(k2 >= 0);
  rasterize(k2 | (1 << 26));
  CHECK(entries[k2].subs_queued == (1 << 1));
  CHECK(k2 >= ahead_of_cap || ahead_of[k2] == NULL);
  CHECK(ahead_rest.n == rest_before);

  // 6. rasterize() on the same glyph at a 2nd distinct phase (phase 3): records into fg_pending without touching
  //    ahead_rest mid-paint and sets ahead_in_paint; mb_text_flush_ahead() enqueues {0, 2} into ahead_rest and clears
  //    ahead_in_paint.
  rasterize(k2 | (3 << 26));
  CHECK(entries[k2].subs_queued == (uint8_t)((1 << 1) | (1 << 3)));
  CHECK(ahead_in_paint_local);
  CHECK(ahead_in_paint);
  CHECK(n_fg_pending == 1);
  CHECK(ahead_rest.n == rest_before);
  mb_text_flush_ahead();
  CHECK(!ahead_in_paint_local);
  CHECK(!ahead_in_paint);
  CHECK(n_fg_pending == 0);
  CHECK(entries[k2].subs_queued == 0x0F);
  Ahead *a2 = k2 < ahead_of_cap ? ahead_of[k2] : NULL;
  CHECK(a2 != NULL);
  if (a2) {
    CHECK(a2->want_mask == (uint8_t)((1 << 0) | (1 << 2)));
    CHECK(a2->first_mask == 0);
  }
  CHECK(ahead_rest.n == rest_before + 1);

  ahead_forget();
  drain_ahead_queues_test();
  free(held_px);
  held_px = NULL;
  held_key = -1;
}

// Reference probe that unconditionally runs TranslateColorGlyphRun + HasVariations (pre-Perf-43 behavior).
struct RefColorProbe : public IDWriteTextRenderer {
  int color = 0;
  int static_weight = 0;
  STDMETHOD(QueryInterface)(REFIID iid, void **o) override {
    if (iid == __uuidof(IUnknown) || iid == __uuidof(IDWritePixelSnapping) ||
        iid == __uuidof(IDWriteTextRenderer)) {
      *o = this;
      return S_OK;
    }
    *o = NULL;
    return E_NOINTERFACE;
  }
  STDMETHOD_(ULONG, AddRef)() override { return 1; }
  STDMETHOD_(ULONG, Release)() override { return 1; }
  STDMETHOD(IsPixelSnappingDisabled)(void *, BOOL *d) override {
    *d = TRUE;
    return S_OK;
  }
  STDMETHOD(GetCurrentTransform)(void *, DWRITE_MATRIX *m) override {
    *m = {1, 0, 0, 1, 0, 0};
    return S_OK;
  }
  STDMETHOD(GetPixelsPerDip)(void *, FLOAT *p) override {
    *p = 1;
    return S_OK;
  }
  STDMETHOD(DrawGlyphRun)(void *, FLOAT x, FLOAT y, DWRITE_MEASURING_MODE mode, DWRITE_GLYPH_RUN const *run,
                          DWRITE_GLYPH_RUN_DESCRIPTION const *desc, IUnknown *) override {
    IDWriteColorGlyphRunEnumerator *runs = NULL;
    if (SUCCEEDED(dw->TranslateColorGlyphRun(x, y, run, desc, mode, NULL, 0, &runs))) {
      color = 1;
      runs->Release();
    }
    IDWriteFontFace5 *f5 = NULL;
    if (run->fontFace && SUCCEEDED(run->fontFace->QueryInterface(__uuidof(IDWriteFontFace5), (void **)&f5))) {
      if (!f5->HasVariations()) {
        int w = (int)f5->GetWeight();
        if (static_weight == 0 || w < static_weight) static_weight = w;
      }
      f5->Release();
    }
    return S_OK;
  }
  STDMETHOD(DrawUnderline)(void *, FLOAT, FLOAT, DWRITE_UNDERLINE const *, IUnknown *) override { return S_OK; }
  STDMETHOD(DrawStrikethrough)(void *, FLOAT, FLOAT, DWRITE_STRIKETHROUGH const *, IUnknown *) override { return S_OK; }
  STDMETHOD(DrawInlineObject)(void *, FLOAT, FLOAT, IDWriteInlineObject *, BOOL, BOOL, IUnknown *) override {
    return S_OK;
  }
};

static void target_release_test(Target *t) {
  if (t->white) t->white->Release();
  if (t->black) t->black->Release();
  if (t->rt) t->rt->Release();
  if (t->bitmap) t->bitmap->Release();
  if (t->fine_black) t->fine_black->Release();
  if (t->fine_rt) t->fine_rt->Release();
  if (t->fine_bitmap) t->fine_bitmap->Release();
  free(t->fine_a);
  *t = {};
}

static void test_color_probe_and_weight(void) {
  if (!dw || !d2d || !wic) return;
  const WCHAR s_ascii[] = {L'A', 0};
  const WCHAR s_cjk[] = {0x4E2D, 0};
  const WCHAR s_emoji[] = {0xD83D, 0xDE00, 0};
  const WCHAR *samples[3] = {s_ascii, s_cjk, s_emoji};
  const int lens[3] = {1, 1, 2};
  const int weights[3] = {400, 500, 700};
  for (int si = 0; si < 3; si++) {
    for (int wi = 0; wi < 3; wi++) {
      int w = weights[wi];
      IDWriteTextLayout *l1 = make_layout(samples[si], lens[si], 16.0, w, 0);
      IDWriteTextLayout *l2 = make_layout(samples[si], lens[si], 16.0, w, 0);
      CHECK(l1 != NULL && l2 != NULL);
      if (!l1 || !l2) {
        if (l1) l1->Release();
        if (l2) l2->Release();
        continue;
      }
      ClusterBounds cb = {};
      measure_bounds(l1, w, &cb);
      RefColorProbe ref;
      l2->Draw(NULL, &ref, 0, 0);
      CHECK(cb.valid);
      CHECK(cb.color == ref.color);
      if (w > 400 && w < 700) {
        CHECK(cb.static_weight == ref.static_weight);
      } else {
        CHECK(cb.static_weight == 0);
      }
      ClusterBounds ref_cb = cb;
      ref_cb.static_weight = ref.static_weight;
      CHECK(grown_fine(&cb, 16.0, w, 2.0) == grown_fine(&ref_cb, 16.0, w, 2.0));
      l1->Release();
      l2->Release();
    }
  }
}

static void test_lazy_target_and_failure_zero(void) {
  if (!dw || !d2d || !wic) return;
  text_scale = 2.0;
  const WCHAR sM[] = {L'M', 0};
  IDWriteTextLayout *l = make_layout(sM, 1, 16.0, 400, 0);
  CHECK(l != NULL);
  if (!l) return;
  ClusterBounds cb = {};
  measure_bounds(l, 400, &cb);

  // 1. draw_fine path (mono && !ct && size * sc >= 15.0) must NOT initialize t.rt or t.bitmap.
  Target t = {};
  t.d2d = d2d;
  t.wic = wic;
  Drawn d = {};
  draw_cluster(l, &cb, 2.0, 0.0, 16.0, 400, &t, &d);
  CHECK(d.px != NULL && d.pw > 0 && d.ph > 0);
  CHECK(t.rt == NULL && t.bitmap == NULL);
  CHECK(t.fine_rt != NULL);
  CHECK(d.bounds.valid && d.bounds.box_w == cb.box_w && d.bounds.box_h == cb.box_h);
  free(d.px);
  target_release_test(&t);

  // 2. Forced target_ensure failure on non-fine path (size * sc < 15.0, t.d2d == NULL) must zero *d completely.
  Target t_fail = {};
  t_fail.d2d = NULL;
  t_fail.wic = wic;
  Drawn d_fail = {};
  draw_cluster(l, &cb, 1.0, 0.0, 10.0, 400, &t_fail, &d_fail);
  CHECK(d_fail.w == 0.0 && d_fail.h == 0.0 && d_fail.ox == 0.0 && d_fail.oy == 0.0);
  CHECK(d_fail.pw == 0 && d_fail.ph == 0 && d_fail.px == NULL && d_fail.color == 0);
  CHECK(!d_fail.bounds.valid);
  target_release_test(&t_fail);

  // 3. Forced draw_fine failure falling back to target_ensure failure (t.d2d == NULL) must also zero *d completely.
  Target t_fail2 = {};
  t_fail2.d2d = NULL;
  t_fail2.wic = wic;
  Drawn d_fail2 = {};
  draw_cluster(l, &cb, 2.0, 0.0, 16.0, 400, &t_fail2, &d_fail2);
  CHECK(d_fail2.w == 0.0 && d_fail2.h == 0.0 && d_fail2.ox == 0.0 && d_fail2.oy == 0.0);
  CHECK(d_fail2.pw == 0 && d_fail2.ph == 0 && d_fail2.px == NULL && d_fail2.color == 0);
  CHECK(!d_fail2.bounds.valid);
  target_release_test(&t_fail2);
  l->Release();
}

static void test_cross_phase_bounds_reuse(void) {
  if (!dw || !d2d || !wic) return;
  ahead_forget();
  text_scale = 2.0;
  wchar_t sR[] = L"R";
  int k = mb_host_text_key(sR, 16.0, 500, 0);
  CHECK(k >= 0);
  if (k < 0) return;

  // 1. Worker finishes phase 0 and produces Drawn::bounds; rasterize() backfills entries[k].bounds from d.bounds.
  entries[k].bounds = {};
  entries[k].subs_queued = 0;
  int32_t keys0[1] = {k | (0 << 26)};
  mb_host_glyphs_ahead(keys0, 1);
  Ahead *a = k < ahead_of_cap ? ahead_of[k] : NULL;
  CHECK(a != NULL);
  if (!a) return;
  CHECK(!a->bounds.valid);
  IDWriteTextLayout *wl = layout_with(a->text, a->len, a->format, a->typography);
  CHECK(wl != NULL);
  if (!wl) return;
  ClusterBounds wcb = a->bounds;
  measure_bounds(wl, a->weight, &wcb);
  CHECK(wcb.valid && wcb.box_w > 0.0 && wcb.box_h > 0.0);
  Target wt = {};
  wt.d2d = d2d;
  wt.wic = wic;
  Drawn wd = {};
  draw_cluster(wl, &wcb, a->scale, sub_dx(0) / a->scale, a->size, a->weight, &wt, &wd);
  CHECK(wd.px != NULL && wd.bounds.valid);
  EnterCriticalSection(&ahead_lock);
  a->want_mask &= (uint8_t)~0x01;
  a->first_mask &= (uint8_t)~0x01;
  a->drawing_mask |= 0x01;
  LeaveCriticalSection(&ahead_lock);
  ahead_finish_phase(a, 0, true, wd);
  wl->Release();

  CHECK(!entries[k].bounds.valid);
  rasterize(k | (0 << 26));
  CHECK(entries[k].bounds.valid);
  CHECK(entries[k].bounds.box_w == wcb.box_w && entries[k].bounds.box_h == wcb.box_h);
  CHECK(entries[k].bounds.x0 == wcb.x0 && entries[k].bounds.y0 == wcb.y0);
  CHECK(entries[k].bounds.x1 == wcb.x1 && entries[k].bounds.y1 == wcb.y1);
  CHECK(entries[k].bounds.base == wcb.base && entries[k].bounds.static_weight == wcb.static_weight);

  // 2. Next ahead_enqueue_one copies valid e->bounds into a2->bounds by value.
  int32_t keys1[1] = {k | (1 << 26)};
  mb_host_glyphs_ahead(keys1, 1);
  Ahead *a2 = k < ahead_of_cap ? ahead_of[k] : NULL;
  CHECK(a2 != NULL);
  if (a2) {
    CHECK(a2->bounds.valid);
    CHECK(a2->bounds.box_w == wcb.box_w && a2->bounds.box_h == wcb.box_h);
  }

  // 3. All 4 subpixel phases produce byte-identical RGBA and geometry when reusing ClusterBounds + SetMaxWidth/Height.
  Target t_ref = {};
  t_ref.d2d = d2d;
  t_ref.wic = wic;
  for (int s = 0; s < SUB_COUNT; s++) {
    IDWriteTextLayout *l_ref = layout_with(entries[k].len ? pool + entries[k].off : L"", entries[k].len,
                                           format_for(entries[k].size, entries[k].weight, entries[k].style),
                                           typography_for(entries[k].style));
    IDWriteTextLayout *l_reuse = layout_with(entries[k].len ? pool + entries[k].off : L"", entries[k].len,
                                             format_for(entries[k].size, entries[k].weight, entries[k].style),
                                             typography_for(entries[k].style));
    CHECK(l_ref != NULL && l_reuse != NULL);
    if (!l_ref || !l_reuse) {
      if (l_ref) l_ref->Release();
      if (l_reuse) l_reuse->Release();
      continue;
    }
    ClusterBounds cb_ref = {};
    measure_bounds(l_ref, entries[k].weight, &cb_ref);
    ClusterBounds cb_reuse = entries[k].bounds;
    measure_bounds(l_reuse, entries[k].weight, &cb_reuse);
    CHECK(l_reuse->GetMaxWidth() == (FLOAT)cb_reuse.box_w && l_reuse->GetMaxHeight() == (FLOAT)cb_reuse.box_h);
    Drawn d_ref = {}, d_reuse = {};
    draw_cluster(l_ref, &cb_ref, text_scale, sub_dx(s) / text_scale, entries[k].size, entries[k].weight, &t_ref, &d_ref);
    draw_cluster(l_reuse, &cb_reuse, text_scale, sub_dx(s) / text_scale, entries[k].size, entries[k].weight, &wt,
                 &d_reuse);
    CHECK(d_ref.pw == d_reuse.pw && d_ref.ph == d_reuse.ph);
    CHECK(d_ref.w == d_reuse.w && d_ref.h == d_reuse.h && d_ref.ox == d_reuse.ox && d_ref.oy == d_reuse.oy);
    CHECK(d_ref.color == d_reuse.color);
    CHECK(d_ref.px != NULL && d_reuse.px != NULL);
    if (d_ref.px && d_reuse.px && d_ref.pw == d_reuse.pw && d_ref.ph == d_reuse.ph) {
      CHECK(memcmp(d_ref.px, d_reuse.px, (size_t)d_ref.pw * (size_t)d_ref.ph * 4) == 0);
    }
    free(d_ref.px);
    free(d_reuse.px);
    l_ref->Release();
    l_reuse->Release();
  }
  target_release_test(&t_ref);
  target_release_test(&wt);
  ahead_forget();
  drain_ahead_queues_test();
  free(held_px);
  held_px = NULL;
  held_key = -1;
}

static void test_ahead_reenqueue_after_eviction(void) {
  ahead_forget();
  drain_ahead_queues_test();
  text_scale = 2.0;
  wchar_t sE[] = L"E";
  int k = mb_host_text_key(sE, 16.0, 400, 0);
  CHECK(k >= 0);
  if (k < 0) return;

  // 1. Enqueue phase 0, consume & free Ahead (ahead_of[k] == NULL), then re-request phase 0: must re-enqueue and keep subs_queued.
  int32_t k_sub0[1] = {k | (0 << 26)};
  mb_host_glyphs_ahead(k_sub0, 1);
  CHECK(entries[k].subs_queued == 0x01);
  Ahead *a = k < ahead_of_cap ? ahead_of[k] : NULL;
  CHECK(a != NULL);
  if (!a) return;
  Drawn wd = {};
  wd.pw = 2;
  wd.ph = 2;
  wd.px = (uint8_t *)calloc(2 * 2, 4);
  EnterCriticalSection(&ahead_lock);
  a->want_mask = 0;
  a->first_mask = 0;
  a->drawing_mask = 0x01;
  LeaveCriticalSection(&ahead_lock);
  CHECK(ahead_begin_phase(a, 0));
  ahead_finish_phase(a, 0, true, wd);
  Drawn taken = {};
  CHECK(drawn_ahead(k, 0, &taken));
  free(taken.px);
  CHECK(ahead_of[k] == NULL);
  CHECK(entries[k].subs_queued == 0x01);

  mb_host_glyphs_ahead(k_sub0, 1);
  Ahead *a2 = k < ahead_of_cap ? ahead_of[k] : NULL;
  CHECK(a2 != NULL);
  CHECK(entries[k].subs_queued == 0x01);
  if (a2) {
    CHECK(a2->want_mask == 0x01);
    CHECK(a2->first_mask == 0x01);
  }

  // 2. Same Ahead with multiple phases: take phase 0 while other phases remain, then re-request phase 0.
  int32_t k_sub2[1] = {k | (2 << 26)};
  mb_host_glyphs_ahead(k_sub2, 1);
  CHECK(entries[k].subs_queued == 0x0F);
  CHECK(ahead_of[k] == a2);
  if (a2) {
    Drawn wd0 = {};
    wd0.pw = 2;
    wd0.ph = 2;
    wd0.px = (uint8_t *)calloc(2 * 2, 4);
    EnterCriticalSection(&ahead_lock);
    a2->want_mask &= (uint8_t)~0x01;
    a2->first_mask &= (uint8_t)~0x01;
    a2->drawing_mask |= 0x01;
    LeaveCriticalSection(&ahead_lock);
    CHECK(ahead_begin_phase(a2, 0));
    ahead_finish_phase(a2, 0, true, wd0);
    Drawn t0 = {};
    CHECK(drawn_ahead(k, 0, &t0));
    free(t0.px);
    CHECK(ahead_of[k] == a2);
    CHECK((a2->want_mask & 0x01) == 0 && (a2->have_mask & 0x01) == 0);

    // Re-request phase 0 on the still-alive Ahead: bit 0 must be added back to want_mask & first_mask.
    mb_host_glyphs_ahead(k_sub0, 1);
    CHECK((a2->want_mask & 0x01) != 0);
    CHECK((a2->first_mask & 0x01) != 0);

    // 3a. Race Order 1: foreground marks skip_mask -> re-request clears skip_mask BEFORE worker calls ahead_begin_phase ->
    //     ahead_begin_phase returns true -> ahead_finish_phase retains bitmap in have_mask -> drawn_ahead retrieves it.
    EnterCriticalSection(&ahead_lock);
    a2->want_mask &= (uint8_t)~0x01;
    a2->first_mask &= (uint8_t)~0x01;
    a2->drawing_mask |= 0x01;
    LeaveCriticalSection(&ahead_lock);
    Drawn miss1 = {};
    CHECK(!drawn_ahead(k, 0, &miss1));
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->drawing_mask & 0x01) != 0 && (a2->skip_mask & 0x01) != 0);
    LeaveCriticalSection(&ahead_lock);

    mb_host_glyphs_ahead(k_sub0, 1);
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->skip_mask & 0x01) == 0 && (a2->drawing_mask & 0x01) != 0);
    LeaveCriticalSection(&ahead_lock);

    CHECK(ahead_begin_phase(a2, 0));
    Drawn wd_keep1 = {};
    wd_keep1.pw = 3;
    wd_keep1.ph = 3;
    wd_keep1.px = (uint8_t *)malloc(3 * 3 * 4);
    memset(wd_keep1.px, 0x5A, 3 * 3 * 4);
    ahead_finish_phase(a2, 0, true, wd_keep1);
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->have_mask & 0x01) != 0);
    LeaveCriticalSection(&ahead_lock);
    Drawn got1 = {};
    CHECK(drawn_ahead(k, 0, &got1));
    CHECK(got1.pw == 3 && got1.ph == 3 && got1.px != NULL && got1.px[0] == 0x5A);
    free(got1.px);

    // 3b. Race Order 2: foreground marks skip_mask -> worker calls ahead_begin_phase first (returns false and atomically
    //     clears drawing_mask & skip_mask) -> re-request re-adds bit 0 to want_mask & first_mask -> next worker claims
    //     bit 0, ahead_begin_phase returns true, ahead_finish_phase stores bitmap -> drawn_ahead retrieves it.
    mb_host_glyphs_ahead(k_sub0, 1);
    EnterCriticalSection(&ahead_lock);
    a2->want_mask &= (uint8_t)~0x01;
    a2->first_mask &= (uint8_t)~0x01;
    a2->drawing_mask |= 0x01;
    LeaveCriticalSection(&ahead_lock);
    Drawn miss2 = {};
    CHECK(!drawn_ahead(k, 0, &miss2));
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->drawing_mask & 0x01) != 0 && (a2->skip_mask & 0x01) != 0);
    LeaveCriticalSection(&ahead_lock);

    CHECK(!ahead_begin_phase(a2, 0));
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->drawing_mask & 0x01) == 0 && (a2->skip_mask & 0x01) == 0);
    LeaveCriticalSection(&ahead_lock);

    mb_host_glyphs_ahead(k_sub0, 1);
    EnterCriticalSection(&ahead_lock);
    CHECK((a2->want_mask & 0x01) != 0 && (a2->first_mask & 0x01) != 0);
    a2->want_mask &= (uint8_t)~0x01;
    a2->first_mask &= (uint8_t)~0x01;
    a2->drawing_mask |= 0x01;
    LeaveCriticalSection(&ahead_lock);

    CHECK(ahead_begin_phase(a2, 0));
    Drawn wd_keep2 = {};
    wd_keep2.pw = 4;
    wd_keep2.ph = 4;
    wd_keep2.px = (uint8_t *)malloc(4 * 4 * 4);
    memset(wd_keep2.px, 0xA5, 4 * 4 * 4);
    ahead_finish_phase(a2, 0, true, wd_keep2);
    Drawn got2 = {};
    CHECK(drawn_ahead(k, 0, &got2));
    CHECK(got2.pw == 4 && got2.ph == 4 && got2.px != NULL && got2.px[0] == 0xA5);
    free(got2.px);
  }

  // 4. After ahead_forget(), re-requesting phase 0 starts cleanly again.
  ahead_forget();
  drain_ahead_queues_test();
  CHECK(entries[k].subs_queued == 0);
  mb_host_glyphs_ahead(k_sub0, 1);
  CHECK(entries[k].subs_queued == 0x01);
  CHECK(ahead_of[k] != NULL && ahead_of[k]->want_mask == 0x01 && ahead_of[k]->first_mask == 0x01);

  ahead_forget();
  drain_ahead_queues_test();
}

static void test_order_slot_o1_cleanup(void) {
  ahead_forget();
  drain_ahead_queues_test();
  text_scale = 2.0;

  // 1. Enqueue 300 distinct glyphs (> 256 initial order_cap) to exercise ahead_order growth and order_slot reindexing.
  const int N = 300;
  int keys[N];
  for (int i = 0; i < N; i++) {
    WCHAR ch[3] = {(WCHAR)(0x4E00 + i), (WCHAR)(L'A' + (i % 26)), 0};
    keys[i] = mb_host_text_key(ch, 16.0, 400, 0);
    CHECK(keys[i] >= 0);
    int32_t req = keys[i] | (0 << 26);
    mb_host_glyphs_ahead(&req, 1);
  }
  CHECK(order_cap >= 512);
  CHECK(order_n == N);
  for (int i = 0; i < N; i++) {
    Ahead *a = ahead_of[keys[i]];
    CHECK(a != NULL);
    if (a) {
      CHECK(a->order_slot >= 0 && a->order_slot < order_cap);
      CHECK(ahead_order[a->order_slot] == a);
    }
  }

  // 2. Out-of-order drawn_ahead removal (middle, back, front) clears exact slot in O(1) with no dangling pointers.
  int remove_idx[5] = {150, N - 1, 0, 255, 77};
  for (int r = 0; r < 5; r++) {
    int k = keys[remove_idx[r]];
    Ahead *a = ahead_of[k];
    CHECK(a != NULL);
    if (!a) continue;
    int old_slot = a->order_slot;
    Drawn d = {};
    CHECK(!drawn_ahead(k, 0, &d));
    CHECK(ahead_of[k] == NULL);
    CHECK(ahead_order[old_slot] == NULL);
  }
  // Remaining live entries must still point to their exact slot.
  for (int i = 0; i < N; i++) {
    Ahead *a = ahead_of[keys[i]];
    if (!a) continue;
    CHECK(a->order_slot >= 0 && a->order_slot < order_cap);
    CHECK(ahead_order[a->order_slot] == a);
  }

  // 3. Evict via drop_oldest_drawn() and verify front slot cleared cleanly.
  int live_before = 0;
  for (int i = 0; i < N; i++)
    if (ahead_of[keys[i]]) live_before++;
  CHECK(drop_oldest_drawn());
  int live_after = 0;
  for (int i = 0; i < N; i++) {
    Ahead *a = ahead_of[keys[i]];
    if (!a) continue;
    live_after++;
    CHECK(a->order_slot >= 0 && a->order_slot < order_cap);
    CHECK(ahead_order[a->order_slot] == a);
  }
  CHECK(live_after == live_before - 1);

  // 4. ahead_forget() clears all remaining slots cleanly.
  ahead_forget();
  drain_ahead_queues_test();
  CHECK(order_n == 0);
  for (int i = 0; i < N; i++) CHECK(ahead_of[keys[i]] == NULL);
  for (int i = 0; i < order_cap; i++) CHECK(ahead_order[i] == NULL);
}

static void test_ahead_lookahead_pop_and_fg_flush(void) {
  ahead_forget();
  drain_ahead_queues_test();
  text_scale = 2.0;

  // 1. queue_pop_at preserves exact order across offset 0, middle, back, and circular buffer wrap-around.
  AheadQueue q = {};
  Ahead dummy[8] = {};
  for (int i = 0; i < 8; i++) dummy[i].key = i;
  for (int i = 0; i < 6; i++) queue_push(&q, &dummy[i]);  // [0, 1, 2, 3, 4, 5]
  CHECK(queue_pop_at(&q, 2) == &dummy[2]);                 // -> [0, 1, 3, 4, 5]
  CHECK(queue_pop_at(&q, 0) == &dummy[0]);                 // -> [1, 3, 4, 5]
  CHECK(queue_pop_at(&q, 3) == &dummy[5]);                 // -> [1, 3, 4]
  CHECK(queue_pop(&q) == &dummy[1]);                       // -> [3, 4]
  CHECK(queue_pop(&q) == &dummy[3]);                       // -> [4]
  CHECK(queue_pop(&q) == &dummy[4]);                       // -> []
  CHECK(q.n == 0);
  // Advance head near end of cap to exercise wrap-around.
  q.head = q.cap - 2;
  queue_push(&q, &dummy[0]);
  queue_push(&q, &dummy[1]);
  queue_push(&q, &dummy[2]);
  queue_push(&q, &dummy[3]);
  queue_push(&q, &dummy[4]);  // wraps around cap boundary: [0, 1, 2, 3, 4]
  CHECK(queue_pop_at(&q, 3) == &dummy[3]);  // -> [0, 1, 2, 4]
  CHECK(queue_pop(&q) == &dummy[0]);
  CHECK(queue_pop(&q) == &dummy[1]);
  CHECK(queue_pop(&q) == &dummy[2]);
  CHECK(queue_pop(&q) == &dummy[4]);
  CHECK(q.n == 0);
  free(q.at);

  // 2. If a 3rd distinct phase is also rasterized mid-paint before mb_text_flush_ahead(), only the 4th phase is queued.
  wchar_t sT[] = L"T";
  int kt = mb_host_text_key(sT, 16.0, 400, 0);
  CHECK(kt >= 0);
  rasterize(kt | (0 << 26));
  CHECK(ahead_in_paint_local && n_fg_pending == 0);

  // 2b. While ahead_in_paint_local is true, mb_host_glyphs_ahead routes new items to ahead_paint (not ahead_first).
  wchar_t sP[] = L"P";
  int kp = mb_host_text_key(sP, 16.0, 400, 0);
  CHECK(kp >= 0);
  int32_t req_p[1] = {kp | (0 << 26)};
  int first_before = ahead_first.n;
  int paint_before = ahead_paint.n;
  mb_host_glyphs_ahead(req_p, 1);
  CHECK(ahead_paint.n == paint_before + 1);
  CHECK(ahead_first.n == first_before);

  rasterize(kt | (1 << 26));
  CHECK(n_fg_pending == 1);
  rasterize(kt | (2 << 26));
  CHECK(n_fg_pending == 2);
  CHECK(entries[kt].subs_queued == 0x07);
  mb_text_flush_ahead();
  CHECK(!ahead_in_paint_local && !ahead_in_paint && n_fg_pending == 0);
  CHECK(entries[kt].subs_queued == 0x0F);
  Ahead *at = kt < ahead_of_cap ? ahead_of[kt] : NULL;
  CHECK(at != NULL);
  if (at) {
    CHECK(at->want_mask == (1 << 3));
    CHECK(at->first_mask == 0);
  }

  // 3. mb_host_atlas_generation() acts as frame-start fallback flush if rasterize() ran outside present.
  wchar_t sG[] = L"G";
  int kg = mb_host_text_key(sG, 16.0, 400, 0);
  CHECK(kg >= 0);
  rasterize(kg | (0 << 26));
  rasterize(kg | (1 << 26));
  CHECK(ahead_in_paint_local && n_fg_pending == 1);
  (void)mb_host_atlas_generation();
  CHECK(!ahead_in_paint_local && !ahead_in_paint && n_fg_pending == 0);
  CHECK(entries[kg].subs_queued == 0x0F);

  // 4. ahead_finish_phase_ex propagates d.bounds into a->bounds and supports fused unref.
  if (at) {
    EnterCriticalSection(&ahead_lock);
    at->want_mask = 0;
    at->drawing_mask = (1 << 3);
    at->bounds = {};
    int refs_before = at->refs;
    at->refs++;
    LeaveCriticalSection(&ahead_lock);
    Drawn d = {};
    d.pw = 2;
    d.ph = 2;
    d.px = (uint8_t *)calloc(2 * 2, 4);
    d.bounds.valid = true;
    d.bounds.box_w = 12.5;
    d.bounds.box_h = 18.0;
    bool free_it = false;
    ahead_finish_phase_ex(at, 3, true, d, true, &free_it);
    CHECK(!free_it);
    EnterCriticalSection(&ahead_lock);
    CHECK(at->refs == refs_before);
    CHECK(at->bounds.valid && at->bounds.box_w == 12.5 && at->bounds.box_h == 18.0);
    CHECK((at->have_mask & (1 << 3)) != 0);
    LeaveCriticalSection(&ahead_lock);
  }

  // 5. ahead_forget() clears ahead_in_paint and pending fg_pending cleanly.
  rasterize(kt | (3 << 26));
  ahead_forget();
  drain_ahead_queues_test();
  CHECK(!ahead_in_paint_local && !ahead_in_paint && n_fg_pending == 0);
  free(held_px);
  held_px = NULL;
  held_key = -1;
}

// Reference pre-Perf-70 measure_bounds (Draw with RefColorProbe BEFORE GetMetrics/SetMaxWidth/SetMaxHeight).
static void ref_measure_bounds_old(IDWriteTextLayout *l, int weight, ClusterBounds *cb) {
  RefColorProbe probe;
  l->Draw(NULL, &probe, 0, 0);
  DWRITE_TEXT_METRICS tm;
  DWRITE_LINE_METRICS lm;
  UINT32 nl = 0;
  l->GetMetrics(&tm);
  l->GetLineMetrics(&lm, 1, &nl);
  l->SetMaxWidth(tm.widthIncludingTrailingWhitespace);
  l->SetMaxHeight(tm.height);
  DWRITE_OVERHANG_METRICS om;
  l->GetOverhangMetrics(&om);
  double x0 = -om.left, y0 = -om.top;
  double x1 = tm.widthIncludingTrailingWhitespace + om.right, y1 = tm.height + om.bottom;
  if (probe.color || x1 - x0 <= 0 || y1 - y0 <= 0) {
    x0 = 0;
    y0 = 0;
    x1 = tm.widthIncludingTrailingWhitespace;
    y1 = tm.height;
  }
  cb->x0 = x0;
  cb->y0 = y0;
  cb->x1 = x1;
  cb->y1 = y1;
  cb->base = nl ? lm.baseline : 0;
  cb->box_w = tm.widthIncludingTrailingWhitespace;
  cb->box_h = tm.height;
  cb->color = probe.color;
  cb->static_weight = (weight > 400 && weight < 700) ? probe.static_weight : 0;
  cb->valid = true;
}

static void ref_fine_downsample_nogrow_old(const uint8_t *src, UINT stride, int pw, int ph, uint8_t *px) {
  for (int y = 0; y < ph; y++) {
    const uint8_t *row0 = src + (size_t)(y * FINE) * stride;
    for (int x = 0; x < pw; x++) {
      int inv = 0;
      const uint8_t *cell = row0 + (size_t)(x * FINE) * 4;
      for (int j = 0; j < FINE; j++) {
        const uint8_t *s = cell + (size_t)j * stride;
        for (int k = 0; k < FINE; k++) inv += s[k * 4 + 1];
      }
      uint8_t c = fine_cover_from_sum(255 * FINE * FINE - inv);
      uint8_t *o = px + ((size_t)y * pw + x) * 4;
      o[0] = o[1] = o[2] = o[3] = c;
    }
  }
}

static void test_measure_bounds_reorder_and_nogrow_parity(void) {
  init();
  if (!dw || !d2d || !wic) return;

  // 1. Multi-pixel fine_downsample_nogrow with non-tight padded stride must be byte-exact against old loop.
  {
    const int pw = 7, ph = 5;
    const int fw = pw * FINE, fh = ph * FINE;
    const UINT stride = (UINT)(fw * 4 + 28);
    uint8_t *src = (uint8_t *)malloc((size_t)fh * stride);
    for (int y = 0; y < fh; y++) {
      uint8_t *row = src + (size_t)y * stride;
      for (UINT b = 0; b < stride; b++) row[b] = (uint8_t)((y * 73 + (int)b * 31) & 0xFF);
    }
    uint8_t *got = (uint8_t *)calloc((size_t)pw * ph, 4);
    uint8_t *want = (uint8_t *)calloc((size_t)pw * ph, 4);
    fine_downsample_nogrow(src, stride, pw, ph, got);
    ref_fine_downsample_nogrow_old(src, stride, pw, ph, want);
    CHECK(memcmp(got, want, (size_t)pw * ph * 4) == 0);
    free(src);
    free(got);
    free(want);
  }

  // 2. Verify reordered measure_bounds (SetMax before Draw) is bit-exact against old Draw-first RefColorProbe across
  //    ClearType (<1.25x), small gray (<15px), fine gray (>=15px), styles (regular/italic/mono/serif), weights, emoji.
  const WCHAR s_a[] = {L'A', 0};
  const WCHAR s_han[] = {0x4E2D, 0};
  const WCHAR s_emoji[] = {0xD83D, 0xDE00, 0};
  const WCHAR s_keycap[] = {L'1', 0xFE0F, 0x20E3, 0};
  const WCHAR *samples[4] = {s_a, s_han, s_emoji, s_keycap};
  const int lens[4] = {1, 1, 2, 3};
  const double sizes[3] = {14.0, 10.0, 15.0};
  const double scales[3] = {1.0, 1.25, 2.0};
  const int styles[4] = {0, 1, 2, 4};
  const int weights[3] = {400, 500, 700};

  Target t1 = {}, t2 = {};
  t1.d2d = d2d;
  t1.wic = wic;
  t2.d2d = d2d;
  t2.wic = wic;
  for (int mode = 0; mode < 3; mode++) {
    double sz = sizes[mode], sc = scales[mode];
    for (int st_i = 0; st_i < 4; st_i++) {
      int st = styles[st_i];
      for (int si = 0; si < 4; si++) {
        for (int wi = 0; wi < 3; wi++) {
          int w = weights[wi];
          IDWriteTextLayout *l1 = make_layout(samples[si], lens[si], sz, w, st);
          IDWriteTextLayout *l2 = make_layout(samples[si], lens[si], sz, w, st);
          CHECK(l1 != NULL && l2 != NULL);
          if (!l1 || !l2) {
            if (l1) l1->Release();
            if (l2) l2->Release();
            continue;
          }
          ClusterBounds cb_new = {}, cb_old = {};
          measure_bounds(l1, w, &cb_new);
          ref_measure_bounds_old(l2, w, &cb_old);
          CHECK(cb_new.valid && cb_old.valid);
          CHECK(cb_new.color == cb_old.color);
          CHECK(cb_new.static_weight == cb_old.static_weight);
          CHECK(cb_new.x0 == cb_old.x0 && cb_new.y0 == cb_old.y0);
          CHECK(cb_new.x1 == cb_old.x1 && cb_new.y1 == cb_old.y1);
          CHECK(cb_new.box_w == cb_old.box_w && cb_new.box_h == cb_old.box_h);
          Drawn d1 = {}, d2 = {};
          draw_cluster(l1, &cb_new, sc, 0.0, sz, w, &t1, &d1);
          draw_cluster(l2, &cb_old, sc, 0.0, sz, w, &t2, &d2);
          CHECK(d1.pw == d2.pw && d1.ph == d2.ph && d1.color == d2.color);
          if (d1.px && d2.px && d1.pw == d2.pw && d1.ph == d2.ph) {
            CHECK(memcmp(d1.px, d2.px, (size_t)d1.pw * (size_t)d1.ph * 4) == 0);
          }
          free(d1.px);
          free(d2.px);
          l1->Release();
          l2->Release();
        }
      }
    }
  }
  target_release_test(&t1);
  target_release_test(&t2);
}

struct BenchWorkerCfg {
  bool use_perf70;
  bool stop;
  int expected_workers;
  LONG workers_ready;
  HANDLE ready_evt;
  LONG worker_drawn;
  LONG worker_skipped;
};

static BenchWorkerCfg g_bench_cfg;

static DWORD WINAPI bench_worker_thread(void *) {
  CoInitializeEx(NULL, COINIT_MULTITHREADED);
  Target t = {};
  D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory), NULL, (void **)&t.d2d);
  CoCreateInstance(CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, __uuidof(IWICImagingFactory), (void **)&t.wic);
  if (InterlockedIncrement(&g_bench_cfg.workers_ready) == g_bench_cfg.expected_workers && g_bench_cfg.ready_evt) {
    SetEvent(g_bench_cfg.ready_evt);
  }
  for (;;) {
    EnterCriticalSection(&ahead_lock);
    Ahead *a = NULL;
    uint8_t claim = 0;
    for (;;) {
      while (!g_bench_cfg.stop && ahead_paint.n == 0 && ahead_first.n == 0 &&
             ((g_bench_cfg.use_perf70 && ahead_in_paint) || ahead_rest.n == 0)) {
        SleepConditionVariableCS(&ahead_more, &ahead_lock, INFINITE);
      }
      if (g_bench_cfg.stop) {
        LeaveCriticalSection(&ahead_lock);
        ID2D1Factory *d2d_local = t.d2d;
        IWICImagingFactory *wic_local = t.wic;
        target_release_test(&t);
        if (d2d_local) d2d_local->Release();
        if (wic_local) wic_local->Release();
        CoUninitialize();
        return 0;
      }
      if (ahead_paint.n) {
        a = queue_pop(&ahead_paint);
        uint8_t f = (uint8_t)(a->want_mask & a->paint_mask);
        claim = (uint8_t)(f & -f);
      } else if (ahead_first.n) {
        if (g_bench_cfg.use_perf70 && ahead_in_paint) {
          Ahead *h = ahead_first.at[ahead_first.head];
          if (h->dropped || (h->want_mask & h->first_mask) == 0) {
            queue_pop(&ahead_first);
            if (ahead_unref(h)) {
              LeaveCriticalSection(&ahead_lock);
              ahead_free(h);
              EnterCriticalSection(&ahead_lock);
            }
            continue;
          }
          int off = ahead_first.n > PAINT_LOOKAHEAD ? PAINT_LOOKAHEAD : 0;
          a = queue_pop_at(&ahead_first, off);
        } else {
          a = queue_pop(&ahead_first);
        }
        uint8_t f = (uint8_t)(a->want_mask & a->first_mask);
        claim = (uint8_t)(f & -f);
      } else {
        a = queue_pop(&ahead_rest);
        claim = (uint8_t)(a->want_mask & ~a->first_mask);
      }
      if (a->dropped) claim = 0;
      if (claim) break;
      if (ahead_unref(a)) {
        LeaveCriticalSection(&ahead_lock);
        ahead_free(a);
        EnterCriticalSection(&ahead_lock);
      }
    }
    a->want_mask &= (uint8_t)~claim;
    a->first_mask &= (uint8_t)~claim;
    a->paint_mask &= (uint8_t)~claim;
    a->drawing_mask |= claim;
    ClusterBounds cb = a->bounds;
    LeaveCriticalSection(&ahead_lock);
    IDWriteTextLayout *l = t.d2d && t.wic ? layout_with(a->text, a->len, a->format, a->typography) : NULL;
    if (l) measure_bounds(l, a->weight, &cb);
    int last_s = -1;
    for (int s = 0; s < SUB_COUNT; s++) {
      if (claim & (1 << s)) last_s = s;
    }
    bool unreffed = false;
    bool free_it = false;
    for (int s = 0; s < SUB_COUNT; s++) {
      uint8_t bit = (uint8_t)(1 << s);
      if (!(claim & bit)) continue;
      if (!ahead_begin_phase(a, s)) {
        InterlockedIncrement(&g_bench_cfg.worker_skipped);
        continue;
      }
      Drawn d = {};
      bool built = l != NULL;
      if (built) draw_cluster(l, &cb, a->scale, sub_dx(s) / a->scale, a->size, a->weight, &t, &d);
      bool do_unref = (s == last_s);
      EnterCriticalSection(&ahead_lock);
      a->drawing_mask &= (uint8_t)~bit;
      bool skipped = (a->skip_mask & bit) != 0;
      a->skip_mask &= (uint8_t)~bit;
      if (built && !a->dropped && !skipped) {
        if (g_bench_cfg.use_perf70 && d.bounds.valid && !a->bounds.valid) a->bounds = d.bounds;
        a->drawn[s] = d;
        a->have_mask |= bit;
        InterlockedIncrement(&g_bench_cfg.worker_drawn);
      } else {
        free(d.px);
        if (skipped) InterlockedIncrement(&g_bench_cfg.worker_skipped);
      }
      if (do_unref) {
        free_it = ahead_unref(a);
        unreffed = true;
      }
      LeaveCriticalSection(&ahead_lock);
    }
    if (l) l->Release();
    if (!unreffed) {
      EnterCriticalSection(&ahead_lock);
      free_it = ahead_unref(a);
      LeaveCriticalSection(&ahead_lock);
    }
    if (free_it) ahead_free(a);
  }
}

static double now_ms(LARGE_INTEGER freq) {
  LARGE_INTEGER t;
  QueryPerformanceCounter(&t);
  return (double)t.QuadPart * 1000.0 / (double)freq.QuadPart;
}

static int cmp_double(const void *a, const void *b) {
  double da = *(const double *)a, db = *(const double *)b;
  return da < db ? -1 : (da > db ? 1 : 0);
}

static double median_of(double *v, int n) {
  double tmp[16];
  for (int i = 0; i < n; i++) tmp[i] = v[i];
  qsort(tmp, (size_t)n, sizeof(double), cmp_double);
  return tmp[n / 2];
}

// Simulates baseline (pre-Perf-70) foreground rasterize() on a single glyph: immediate mid-paint ahead_rest wake on
// moved, without setting ahead_in_paint.
static bool rasterize_baseline_bench(int full_key) {
  int key = full_key & 0x03FFFFFF;
  int sub = (full_key >> 26) & 7;
  if (sub >= SUB_COUNT) sub = 0;
  free(held_px);
  held_px = NULL;
  held_key = -1;
  Drawn d = {};
  uint8_t bit = (uint8_t)(1 << sub);
  glyph_entry *e = &entries[key];
  bool moved = e->subs_queued != 0 && (e->subs_queued & bit) == 0;
  bool hit = drawn_ahead(key, sub, &d);
  if (!hit) {
    IDWriteTextLayout *l = main_layout_for(key);
    measure_bounds(l, e->weight, &e->bounds);
    draw_cluster(l, &e->bounds, text_scale, sub_dx(sub) / text_scale, e->size, e->weight, &main_target, &d);
  } else if (!e->bounds.valid && d.bounds.valid) {
    e->bounds = d.bounds;
  }
  e->subs_queued |= bit;
  if (moved) {
    uint8_t rem = (uint8_t)(SUB_ALL & ~e->subs_queued);
    if (rem && ahead_enqueue_phases(key, rem, 0)) WakeAllConditionVariable(&ahead_more);
  }
  free(d.px);
  return hit;
}

static bool rasterize_perf70_bench(int full_key) {
  int key = full_key & 0x03FFFFFF;
  int sub = (full_key >> 26) & 7;
  if (sub >= SUB_COUNT) sub = 0;
  free(held_px);
  held_px = NULL;
  held_key = -1;
  Drawn d = {};
  uint8_t bit = (uint8_t)(1 << sub);
  glyph_entry *e = &entries[key];
  bool moved = e->subs_queued != 0 && (e->subs_queued & bit) == 0;
  bool hit = drawn_ahead(key, sub, &d);
  if (!hit) {
    if (!ahead_in_paint_local) {
      ahead_in_paint_local = true;
      if (ahead_started) {
        EnterCriticalSection(&ahead_lock);
        ahead_in_paint = true;
        LeaveCriticalSection(&ahead_lock);
      }
    }
    IDWriteTextLayout *l = main_layout_for(key);
    measure_bounds(l, e->weight, &e->bounds);
    draw_cluster(l, &e->bounds, text_scale, sub_dx(sub) / text_scale, e->size, e->weight, &main_target, &d);
  } else if (!e->bounds.valid && d.bounds.valid) {
    e->bounds = d.bounds;
  }
  e->subs_queued |= bit;
  if (moved) {
    uint8_t rem = (uint8_t)(SUB_ALL & ~e->subs_queued);
    if (rem) fg_pending_push(key);
  }
  free(d.px);
  return hit;
}

static void start_bench_workers(HANDLE *th, int nt, bool opt) {
  g_bench_cfg = {};
  g_bench_cfg.use_perf70 = opt;
  g_bench_cfg.expected_workers = nt;
  g_bench_cfg.ready_evt = CreateEventW(NULL, TRUE, FALSE, NULL);
  for (int w = 0; w < nt; w++) th[w] = CreateThread(NULL, 0, bench_worker_thread, NULL, 0, NULL);
  if (g_bench_cfg.ready_evt) {
    WaitForSingleObject(g_bench_cfg.ready_evt, INFINITE);
    CloseHandle(g_bench_cfg.ready_evt);
    g_bench_cfg.ready_evt = NULL;
  }
}

static void stop_bench_workers(HANDLE *th, int nt) {
  EnterCriticalSection(&ahead_lock);
  g_bench_cfg.stop = true;
  WakeAllConditionVariable(&ahead_more);
  LeaveCriticalSection(&ahead_lock);
  WaitForMultipleObjects((DWORD)nt, th, TRUE, INFINITE);
  for (int w = 0; w < nt; w++) CloseHandle(th[w]);
}

static void test_perf70_ab_bench(void) {
  init();
  if (!dw || !d2d || !wic) return;
  ahead_ensure_started();
  text_scale = 2.0;
  LARGE_INTEGER freq;
  QueryPerformanceFrequency(&freq);

  SYSTEM_INFO si;
  GetSystemInfo(&si);
  int n_workers = (int)si.dwNumberOfProcessors - 1;
  if (n_workers < 1) n_workers = 1;
  if (n_workers > 4) n_workers = 4;

  // Build 240 genuinely distinct CJK + ASCII glyphs (verified unique).
  const int TOTAL = 240;
  const int N = 160;
  const int V = 120;
  const int M = 120;
  int keys[TOTAL];
  int32_t req0[TOTAL];
  int32_t req1[M];
  int32_t req1_rev[M];
  int ascii_i = 0;
  for (int i = 0; i < TOTAL; i++) {
    WCHAR ch[2] = {0, 0};
    if (i % 4 == 0 && ascii_i < 60) {
      ch[0] = (WCHAR)(L'!' + ascii_i);
      ascii_i++;
    } else {
      ch[0] = (WCHAR)(0x4E00 + i * 7);
    }
    keys[i] = mb_host_text_key(ch, 15.0, 400, 0);
    CHECK(keys[i] >= 0);
    for (int j = 0; j < i; j++) CHECK(keys[i] != keys[j]);
    req0[i] = keys[i] | ((i & 3) << 26);
  }
  for (int i = 0; i < M; i++) {
    req1[i] = keys[i] | (((i + 1) & 3) << 26);
    req1_rev[M - 1 - i] = req1[i];
  }

  const int PAIRS = 7;

  // --- Bench 1a: Prewarmed batch (O=0, 160 visible glyphs) ---
  double b1_base[PAIRS], b1_opt[PAIRS];
  long b1_base_hits = 0, b1_opt_hits = 0, b1_base_skip = 0, b1_opt_skip = 0;
  for (int p = 0; p < PAIRS; p++) {
    for (int mode = 0; mode < 2; mode++) {
      bool opt = ((p + mode) & 1) != 0;
      ahead_forget();
      drain_ahead_queues_test();
      layout_cache_clear();
      for (int i = 0; i < N; i++) {
        entries[keys[i]].bounds = {};
        entries[keys[i]].subs_queued = 0;
      }
      HANDLE th[4] = {};
      start_bench_workers(th, n_workers, opt);

      mb_host_glyphs_ahead(req0, N);
      double t0 = now_ms(freq);
      int hits = 0;
      for (int i = 0; i < N; i++) {
        if (opt ? rasterize_perf70_bench(req0[i]) : rasterize_baseline_bench(req0[i])) hits++;
      }
      if (opt) mb_text_flush_ahead();
      double elapsed = now_ms(freq) - t0;

      stop_bench_workers(th, n_workers);
      ahead_forget();
      drain_ahead_queues_test();

      if (opt) {
        b1_opt[p] = elapsed;
        b1_opt_hits += hits;
        b1_opt_skip += g_bench_cfg.worker_skipped;
      } else {
        b1_base[p] = elapsed;
        b1_base_hits += hits;
        b1_base_skip += g_bench_cfg.worker_skipped;
      }
    }
  }

  // --- Bench 1b: Mixed queue [120 visible V ... 120 offscreen O] (P1-1 regression guard) ---
  double b1m_base[PAIRS], b1m_opt[PAIRS];
  long b1m_base_hits = 0, b1m_opt_hits = 0, b1m_base_skip = 0, b1m_opt_skip = 0;
  long b1m_base_off = 0, b1m_opt_off = 0;
  for (int p = 0; p < PAIRS; p++) {
    for (int mode = 0; mode < 2; mode++) {
      bool opt = ((p + mode) & 1) != 0;
      ahead_forget();
      drain_ahead_queues_test();
      layout_cache_clear();
      for (int i = 0; i < TOTAL; i++) {
        entries[keys[i]].bounds = {};
        entries[keys[i]].subs_queued = 0;
      }
      HANDLE th[4] = {};
      start_bench_workers(th, n_workers, opt);

      mb_host_glyphs_ahead(req0, TOTAL);
      double t0 = now_ms(freq);
      int hits = 0;
      for (int i = 0; i < V; i++) {
        if (opt ? rasterize_perf70_bench(req0[i]) : rasterize_baseline_bench(req0[i])) hits++;
      }
      if (opt) mb_text_flush_ahead();
      double elapsed = now_ms(freq) - t0;

      stop_bench_workers(th, n_workers);
      int off_done = 0;
      for (int i = V; i < TOTAL; i++) {
        Ahead *a = keys[i] < ahead_of_cap ? ahead_of[keys[i]] : NULL;
        if (a && a->have_mask != 0) off_done++;
      }
      ahead_forget();
      drain_ahead_queues_test();

      if (opt) {
        b1m_opt[p] = elapsed;
        b1m_opt_hits += hits;
        b1m_opt_skip += g_bench_cfg.worker_skipped;
        b1m_opt_off += off_done;
      } else {
        b1m_base[p] = elapsed;
        b1m_base_hits += hits;
        b1m_base_skip += g_bench_cfg.worker_skipped;
        b1m_base_off += off_done;
      }
    }
  }

  // --- Bench 2: Unprewarmed 2nd-phase view_rephase block (120 glyphs, reversed mid-paint prewarm) ---
  double b2_base[PAIRS], b2_opt[PAIRS];
  long b2_opt_hits = 0, b2_opt_skip = 0;
  for (int p = 0; p < PAIRS; p++) {
    for (int mode = 0; mode < 2; mode++) {
      bool opt = ((p + mode) & 1) != 0;
      ahead_forget();
      drain_ahead_queues_test();
      layout_cache_clear();
      for (int i = 0; i < M; i++) {
        entries[keys[i]].bounds = {};
        // Simulate phase already drawn previously so phase 2 triggers `moved == true`.
        entries[keys[i]].subs_queued = (uint8_t)(1 << (i & 3));
      }
      HANDLE th[4] = {};
      start_bench_workers(th, n_workers, opt);

      double t0 = now_ms(freq);
      if (opt) mb_host_glyphs_ahead(req1_rev, M);
      int hits = 0;
      for (int i = 0; i < M; i++) {
        if (opt ? rasterize_perf70_bench(req1[i]) : rasterize_baseline_bench(req1[i])) hits++;
      }
      if (opt) mb_text_flush_ahead();
      double elapsed = now_ms(freq) - t0;

      stop_bench_workers(th, n_workers);
      ahead_forget();
      drain_ahead_queues_test();

      if (opt) {
        b2_opt[p] = elapsed;
        b2_opt_hits += hits;
        b2_opt_skip += g_bench_cfg.worker_skipped;
      } else {
        b2_base[p] = elapsed;
      }
    }
  }

  double m1_b = median_of(b1_base, PAIRS), m1_o = median_of(b1_opt, PAIRS);
  double m1m_b = median_of(b1m_base, PAIRS), m1m_o = median_of(b1m_opt, PAIRS);
  double m2_b = median_of(b2_base, PAIRS), m2_o = median_of(b2_opt, PAIRS);
  printf(
      "perf70-bench (cpus=%lu, workers=%d, pairs=%d, distinct=%d):\n"
      "  prewarmed_paint_160: base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%) hits=%ld->%ld/%d skips=%ld->%ld\n"
      "  mixed_vis120_off120: base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%) vis_hits=%ld->%ld/%d off_done=%ld->%ld skips=%ld->%ld\n"
      "  rephase_block_120:   base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%) opt_hits=%ld/%d opt_skips=%ld\n",
      (unsigned long)si.dwNumberOfProcessors, n_workers, PAIRS, TOTAL,
      m1_b, m1_o, m1_o - m1_b, (m1_o - m1_b) * 100.0 / m1_b, b1_base_hits, b1_opt_hits, N * PAIRS,
      b1_base_skip, b1_opt_skip,
      m1m_b, m1m_o, m1m_o - m1m_b, (m1m_o - m1m_b) * 100.0 / m1m_b, b1m_base_hits, b1m_opt_hits, V * PAIRS,
      b1m_base_off, b1m_opt_off, b1m_base_skip, b1m_opt_skip,
      m2_b, m2_o, m2_o - m2_b, (m2_o - m2_b) * 100.0 / m2_b, b2_opt_hits, M * PAIRS, b2_opt_skip);
  fflush(stdout);
}

// Reference pre-Perf-79 DirectWrite mb_host_shape (unaccelerated baseline for 0-ULP parity and A/B benchmarking).
static int32_t ref_mb_host_shape_dw(moonbit_string_t text, double size, int32_t weight, int32_t style, double *out) {
  init();
  int32_t len = Moonbit_array_length(text);
  int32_t cap = Moonbit_array_length(out) / 4;
  const WCHAR *s = (const WCHAR *)text;
  IDWriteTextLayout *l = make_layout(s, len, size, weight, style);
  static DWRITE_CLUSTER_METRICS *rcm;
  static UINT32 rcm_cap;
  UINT32 n = 0;
  if (l->GetClusterMetrics(rcm, rcm_cap, &n) == E_NOT_SUFFICIENT_BUFFER) {
    rcm_cap = n * 2;
    rcm = (DWRITE_CLUSTER_METRICS *)realloc(rcm, rcm_cap * sizeof *rcm);
    l->GetClusterMetrics(rcm, rcm_cap, &n);
  }
  int32_t k = 0, pos = 0;
  for (UINT32 i = 0; i < n && k < cap; i++) {
    int clen = rcm[i].length;
    WCHAR c = s[pos];
    double adv = rcm[i].width;
    int key;
    if (c == '\n' || rcm[i].isNewline) {
      adv = 0;
      key = -1;
    } else if (c == ' ' || c == '\t') {
      key = -1;
    } else {
      key = intern(s + pos, clen, size, weight, style);
    }
    out[k * 4] = pos;
    out[k * 4 + 1] = clen;
    out[k * 4 + 2] = adv < 0 ? 0 : adv;
    out[k * 4 + 3] = key;
    k++;
    pos += clen;
  }
  l->Release();
  punct_solid(s, size, out, k);
  return k;
}

static void test_perf79_paint_promo(void) {
  ahead_forget();
  drain_ahead_queues_test();
  text_scale = 2.0;

  wchar_t s1[] = L"X";
  wchar_t s2[] = L"Y";
  wchar_t s3[] = L"Z";
  int k1 = mb_host_text_key(s1, 15.0, 400, 0);
  int k2 = mb_host_text_key(s2, 15.0, 400, 0);
  int k3 = mb_host_text_key(s3, 15.0, 400, 0);
  CHECK(k1 >= 0 && k2 >= 0 && k3 >= 0);

  // 1. Layout queues k1 at phase 0 into ahead_first (ahead_in_paint == false, paint_mask == 0).
  int32_t lay1[1] = {k1 | (0 << 26)};
  mb_host_glyphs_ahead(lay1, 1);
  CHECK(!ahead_in_paint_local && !ahead_in_paint);
  CHECK(ahead_first.n == 1 && ahead_paint.n == 0 && ahead_rest.n == 0);
  Ahead *a1 = ahead_of[k1];
  CHECK(a1 != NULL && a1->want_mask == 0x01 && a1->first_mask == 0x01 && a1->paint_mask == 0x00);

  // 2. Frame-start paint promotion sends k1 with MB_GLYPH_PAINT_PRIO: activates ahead_in_paint immediately AND
  //    promotes k1 into ahead_paint without queueing phases 1..3 into ahead_rest.
  int32_t promo1[1] = {k1 | (0 << 26) | MB_GLYPH_PAINT_PRIO};
  mb_host_glyphs_ahead(promo1, 1);
  CHECK(ahead_in_paint_local && ahead_in_paint);
  CHECK(ahead_paint.n == 1 && ahead_rest.n == 0);
  CHECK(a1 != NULL && a1->want_mask == 0x01 && a1->first_mask == 0x01 && a1->paint_mask == 0x01);
  CHECK(entries[k1].subs_queued == 0x01);

  // 3. Re-promoting the same phase is a no-op (zero duplicate ahead_paint queue pushes).
  mb_host_glyphs_ahead(promo1, 1);
  CHECK(ahead_paint.n == 1);

  // 4. Fresh glyph with MB_GLYPH_PAINT_PRIO goes straight to ahead_paint with paint_mask set.
  int32_t promo2[1] = {k2 | (2 << 26) | MB_GLYPH_PAINT_PRIO};
  mb_host_glyphs_ahead(promo2, 1);
  CHECK(ahead_paint.n == 2 && ahead_first.n == 1);
  Ahead *a2 = ahead_of[k2];
  CHECK(a2 != NULL && a2->want_mask == (1 << 2) && a2->first_mask == (1 << 2) && a2->paint_mask == (1 << 2));

  // 5. Already-ready (have_mask) or in-progress (drawing_mask) glyph is NOT re-pushed on promotion; in-progress
  //    clears skip_mask.
  int32_t lay3[1] = {k3 | (1 << 26)};
  mb_text_flush_ahead();
  CHECK(!ahead_in_paint_local && !ahead_in_paint);
  mb_host_glyphs_ahead(lay3, 1);
  Ahead *a3 = ahead_of[k3];
  CHECK(a3 != NULL);
  if (a3) {
    EnterCriticalSection(&ahead_lock);
    a3->want_mask = 0;
    a3->first_mask = 0;
    a3->drawing_mask = (1 << 1);
    a3->skip_mask = (1 << 1);
    LeaveCriticalSection(&ahead_lock);
    int paint_n_before = ahead_paint.n;
    int32_t promo3[1] = {k3 | (1 << 26) | MB_GLYPH_PAINT_PRIO};
    mb_host_glyphs_ahead(promo3, 1);
    CHECK(ahead_paint.n == paint_n_before);
    EnterCriticalSection(&ahead_lock);
    CHECK(a3->skip_mask == 0 && a3->paint_mask == 0);
    LeaveCriticalSection(&ahead_lock);
  }

  mb_text_flush_ahead();
  ahead_forget();
  drain_ahead_queues_test();
}

static void check_shape_pair(const WCHAR *ws, double size, int weight, int style, int cap_override) {
  static double out_ref[4096];
  static double out_opt[4096];
  int max_cl = cap_override > 0 ? cap_override : 1024;
  test_doubles_len = max_cl * 4;
  WCHAR buf[512];
  size_t n = wcslen(ws);
  if (n >= 512) n = 511;
  memcpy(buf, ws, n * sizeof(WCHAR));
  buf[n] = 0;

  int32_t k_ref = ref_mb_host_shape_dw(buf, size, weight, style, out_ref);
  int32_t k_opt = mb_host_shape(buf, size, weight, style, out_opt);
  CHECK(k_opt == k_ref);
  if (k_opt == k_ref) {
    for (int32_t i = 0; i < k_opt * 4; i++) {
      if (out_opt[i] != out_ref[i]) {
        printf("shape mismatch (sz=%.1f w=%d st=%d cap=%d idx=%d): got=%.10g ref=%.10g\n",
               size, weight, style, cap_override, i, out_opt[i], out_ref[i]);
        failed = 1;
        break;
      }
    }
  }
}

static void test_perf79_shape_parity(void) {
  init();
  if (!dw) return;
  static const WCHAR *const corpus[] = {
      L"",
      L" ",
      L"AVATAR To Wa fi fl ff ffi ffl Typography, \"Quoted\" (Test) - 100%.",
      L"if (a != b && c === d) return fn->val <= 42; // TODO: /* ok */\n  let x = 0;",
      L"\x4F60\x597D\xFF0C\x4ECA\x5929\x600E\x4E48\x6837\xFF1F\xFF08\x6D4B\x8BD5\xFF09\xFF0C\x8FD9\x662F\x4E2D\x6587\x6392\x7248\x3002\x4E00\x4E8C\x4E09\x56DB\x4E94\x516D\x4E03\x516B\x4E5D\x5341\xFF01",
      L"2m ago \x00B7 Office-Host-2 \x2014 \x4FEE\x590D Windows \x5361\x987F\xFF08Perf-79\xFF09\xFF0C\x9884\x8BA1\x8017\x65F6\x2026",
      L"2m ago \x00B7 Office-Host-2 \x2014 \x4FEE\x590D Windows \x5361\x987F\xFF08Perf-80\xFF09\xFF0C\x9884\x8BA1\x8017\x65F6\x2026",
      L"https://example.com/very/long/unbroken/path/segment/0123456789abcdef",
      L"line1\r\nline2\tTabbed\nline3",
      L"Hi \xD83D\xDE00 1\xFE0F\x20E3 \x2764\xFE0F\x200D\xD83D\xDD25 ok",
      L"e\x0301 a\x0308 \x0645\x0631\x062D\x0628\x0627 \x3053\x3093\x306B\x3061\x306F \x041F\x0440\x0438\x0432\x0435\x0442",
  };
  const int nc = (int)(sizeof corpus / sizeof corpus[0]);
  const double sizes[] = {10.0, 14.0, 15.3, 20.0};
  const int weights[] = {400, 500, 700};
  const int styles[] = {0, 1, 2, 4, 8, 32, 64, 96};

  for (int si = 0; si < 4; si++) {
    for (int wi = 0; wi < 3; wi++) {
      for (int sti = 0; sti < 8; sti++) {
        // Pass 1 (cold unprobed), Pass 2 (triggers probe at >= 16 calls + populate), Pass 3 (100% warm cached fast path).
        for (int pass = 0; pass < 3; pass++) {
          for (int ci = 0; ci < nc; ci++) {
            check_shape_pair(corpus[ci], sizes[si], weights[wi], styles[sti], 0);
          }
        }
      }
    }
  }
  // Truncated cap checks (cap=1, cap=3) on ligatures, mono, CJK, mixed.
  check_shape_pair(L"office official fi fl", 15.0, 400, 0, 1);
  check_shape_pair(L"office official fi fl", 15.0, 400, 0, 3);
  check_shape_pair(L"const x = 42;", 14.0, 400, 2, 3);
  check_shape_pair(L"\x4F60\x597D\xFF0C\x4E16\x754C\x3002", 15.0, 400, 0, 3);

  static const WCHAR *const fuzz_tokens[] = {
      L"AV", L"To", L"Wa", L"fi", L"fl", L"ffi", L"->", L"!=", L"===", L"0123", L":42;", L"(!?)", L"\"q\"", L"'s'",
      L"perf-79", L"Windows", L"DirectWrite", L"hello", L"world", L",", L".", L"-", L" ", L"\n",
      L"\x4E2D", L"\x56FD", L"\x4E00", L"\x4F60", L"\x597D", L"\x6D4B", L"\x8BD5",
      L"\xFF0C", L"\x3002", L"\xFF08", L"\xFF09", L"\xFF1A", L"\xFF01", L"\xFF1F", L"\x00B7", L"\x2014", L"\x2026",
      L"don\x2019" L"t", L"\x2018" L"a\x2019", L"\x201C" L"q\x201D", L"1\x2013" L"2",
  };
  const int ntok = (int)(sizeof fuzz_tokens / sizeof fuzz_tokens[0]);
  uint32_t rng = 0x5EED79u;
  auto next_rng = [&rng]() -> uint32_t {
    rng = rng * 1664525u + 1013904223u;
    return rng;
  };
  auto run_shape_fuzz = [&](int count) {
    const int fuzz_styles[] = {0, 1, 2, 4, 8, 32, 64};
    const double fuzz_sizes[] = {12.0, 15.0, 20.0};
    for (int iter = 0; iter < count && !failed; iter++) {
      WCHAR fbuf[256];
      int pos = 0;
      int parts = 1 + (int)(next_rng() % 14);
      for (int p = 0; p < parts && pos < 200; p++) {
        const WCHAR *tk = fuzz_tokens[next_rng() % (uint32_t)ntok];
        size_t tl = wcslen(tk);
        if (pos + (int)tl >= 240) break;
        memcpy(fbuf + pos, tk, tl * sizeof(WCHAR));
        pos += (int)tl;
      }
      fbuf[pos] = 0;
      double sz = fuzz_sizes[iter % 3];
      int wt = (iter % 3 == 0) ? 700 : 400;
      int st = fuzz_styles[iter % 7];
      check_shape_pair(fbuf, sz, wt, st, 0);
    }
  };

  // Multi-font parity + 300-string differential fuzz per installed system family (kerning serifs/sans & mono ligatures).
  static const WCHAR *const extra_families[] = {
      L"Calibri", L"Times New Roman", L"Georgia", L"Cambria", L"Consolas", L"Cascadia Code", L"Cascadia Mono",
  };
  const int nfam = (int)(sizeof extra_families / sizeof extra_families[0]);
  int tested_extra = 0;
  for (int fi = 0; fi < nfam; fi++) {
    WCHAR fam[64];
    size_t flen = wcslen(extra_families[fi]);
    memcpy(fam, extra_families[fi], (flen + 1) * sizeof(WCHAR));
    if (!mb_host_face_add_family(1, fam)) continue;
    tested_extra++;
    for (int pass = 0; pass < 3; pass++) {
      for (int ci = 0; ci < nc; ci++) {
        check_shape_pair(corpus[ci], 15.0, 400, 0, 0);
        check_shape_pair(corpus[ci], 15.0, 700, 64, 0);
      }
    }
    run_shape_fuzz(300);
  }
  CHECK(n_shape_fonts > 0);
  mb_host_face_clear(1);
  CHECK(n_shape_fonts == 0);
  CHECK(tested_extra >= 2);

  // Cache invalidation checks: keys_sweep and face_changed.
  check_shape_pair(corpus[2], 15.0, 400, 0, 0);
  CHECK(n_shape_fonts > 0);
  keys_stale = 1;
  keys_sweep();
  CHECK(n_shape_fonts == 0);
  check_shape_pair(corpus[2], 15.0, 400, 0, 0);
  check_shape_pair(corpus[4], 15.0, 400, 0, 0);
  CHECK(n_shape_fonts > 0);
  mb_host_face_set_ligatures(1, 0);
  CHECK(n_shape_fonts == 0);
  check_shape_pair(corpus[2], 15.0, 400, 0, 0);
  mb_host_face_set_ligatures(1, 1);

  // 1,500-string randomized differential fuzz on default font set (0-ULP vs ref_mb_host_shape_dw).
  run_shape_fuzz(1500);
}

static void test_perf79_ab_bench(void) {
  init();
  if (!dw || !d2d || !wic) return;
  ahead_ensure_started();
  text_scale = 2.0;
  LARGE_INTEGER freq;
  QueryPerformanceFrequency(&freq);

  SYSTEM_INFO si;
  GetSystemInfo(&si);
  int n_workers = (int)si.dwNumberOfProcessors - 1;
  if (n_workers < 1) n_workers = 1;
  if (n_workers > 4) n_workers = 4;

  // --- Part 1 A/B: Offscreen-first layout [120 offscreen O ... 120 visible V] -> frame_paint promotion ---
  // Reproduces real Windows chat switch where virtualized list lays out offscreen messages above viewport first
  // (filling ahead_first's head with offscreen glyphs), then frame_paint paints the 120 visible glyphs.
  const int OFF = 120, VIS = 120, TOT = OFF + VIS;
  const int PAIRS = 7;
  int keys[TOT];
  int32_t lay_req[TOT];
  int32_t vis_paint[VIS];
  int32_t vis_promo_rev[VIS];
  for (int i = 0; i < TOT; i++) {
    WCHAR ch[2] = {(WCHAR)(0x5000 + i * 11), 0};
    keys[i] = mb_host_text_key(ch, 15.0, 400, 0);
    CHECK(keys[i] >= 0);
    lay_req[i] = keys[i] | ((i & 3) << 26);
  }
  for (int i = 0; i < VIS; i++) {
    vis_paint[i] = lay_req[OFF + i];
    vis_promo_rev[VIS - 1 - i] = vis_paint[i] | MB_GLYPH_PAINT_PRIO;
  }

  double p1_base[PAIRS], p1_opt[PAIRS], p1s_base[PAIRS], p1s_opt[PAIRS];
  long p1_base_hits = 0, p1_opt_hits = 0, p1_base_off = 0, p1_opt_off = 0;
  for (int p = 0; p < PAIRS; p++) {
    for (int mode = 0; mode < 2; mode++) {
      bool opt = ((p + mode) & 1) != 0;
      ahead_forget();
      drain_ahead_queues_test();
      layout_cache_clear();
      for (int i = 0; i < TOT; i++) {
        entries[keys[i]].bounds = {};
        entries[keys[i]].subs_queued = 0;
      }
      HANDLE th[4] = {};
      start_bench_workers(th, n_workers, true);

      // Layout queues offscreen first, then visible.
      mb_host_glyphs_ahead(lay_req, TOT);
      double t0 = now_ms(freq);
      // Perf-79 frame_paint promotes visible glyphs in reverse order with MB_GLYPH_PAINT_PRIO.
      if (opt) mb_host_glyphs_ahead(vis_promo_rev, VIS);
      int hits = 0;
      for (int i = 0; i < VIS; i++) {
        if (rasterize_perf70_bench(vis_paint[i])) hits++;
      }
      mb_text_flush_ahead();
      double elapsed_vis = now_ms(freq) - t0;

      int off_done = 0;
      for (int i = 0; i < OFF; i++) {
        Ahead *a = keys[i] < ahead_of_cap ? ahead_of[keys[i]] : NULL;
        if (a && a->have_mask != 0) off_done++;
      }

      // Follow-up: user immediately scrolls up to reveal the 120 previously-offscreen glyphs.
      double ts0 = now_ms(freq);
      if (opt) {
        int32_t off_promo_rev[OFF];
        for (int i = 0; i < OFF; i++) off_promo_rev[OFF - 1 - i] = lay_req[i] | MB_GLYPH_PAINT_PRIO;
        mb_host_glyphs_ahead(off_promo_rev, OFF);
      }
      for (int i = 0; i < OFF; i++) {
        (void)rasterize_perf70_bench(lay_req[i]);
      }
      mb_text_flush_ahead();
      double elapsed_scroll = now_ms(freq) - ts0;

      stop_bench_workers(th, n_workers);
      ahead_forget();
      drain_ahead_queues_test();

      if (opt) {
        p1_opt[p] = elapsed_vis;
        p1s_opt[p] = elapsed_vis + elapsed_scroll;
        p1_opt_hits += hits;
        p1_opt_off += off_done;
      } else {
        p1_base[p] = elapsed_vis;
        p1s_base[p] = elapsed_vis + elapsed_scroll;
        p1_base_hits += hits;
        p1_base_off += off_done;
      }
    }
  }
  double m_p1_b = median_of(p1_base, PAIRS), m_p1_o = median_of(p1_opt, PAIRS);
  double m_p1s_b = median_of(p1s_base, PAIRS), m_p1s_o = median_of(p1s_opt, PAIRS);

  // --- Part 2 A/B: mb_host_shape full unfiltered suite (vs pre-Perf-79 DirectWrite ref) ---
  static double s_out[4096];
  test_doubles_len = 4096;
  struct ShapeCase {
    const char *name;
    const WCHAR *text;
    double size;
    int weight;
    int style;
    int iters;
    int kind;  // 0=warm, 1=unique_mono_cold, 2=single_miss_warm, 3=unique_cold_para
  };
  static const ShapeCase cases[] = {
      {"mono_code_warm", L"if (paint_prio && a->want_mask) queue_push(&ahead_paint, a); // Perf-79", 14.0, 400, 2, 200, 0},
      {"mono_code_uniq", L"mono_unique", 14.0, 400, 2, 200, 1},
      {"english_warm", L"Fixed paint glyphs hang on Windows chat switch by promoting visible glyphs.", 15.0, 400, 0, 200, 0},
      {"cjk_punct_warm", L"\x4F60\x597D\xFF0C\x8FD9\x662F\x4E00\x6761\x5305\x542B\x4E2D\x6587\x6807\x70B9\xFF08\x6D4B\x8BD5\xFF09\xFF0C\x7528\x4E8E\x9A8C\x8BC1\x5207\x6362\x4F1A\x8BDD\x6392\x7248\x6027\x80FD\x3002", 15.0, 400, 0, 200, 0},
      {"mixed_row_warm", L"2m ago \x00B7 Office-Host-2 \x2014 \x4FEE\x590D Windows \x5361\x987F\xFF08Perf-79\xFF09\xFF0C\x67E5\x770B\x8BE6\x60C5\x2026", 13.0, 500, 0, 200, 0},
      {"single_miss_warm", L"2m ago \x00B7 Office-Host-2 \x2014 \x4FEE\x590D Windows \x5361\x987F\xFF08Perf-79\xFF09", 13.0, 500, 0, 100, 2},
      {"cold_paragraph", L"cold_para", 15.0, 400, 0, 40, 3},
      {"rtl_emoji_ctrl", L"Hi \xD83D\xDE00 1\xFE0F\x20E3 \x0645\x0631\x062D\x0628\x0627 \x3053\x3093\x306B\x3061\x306F", 15.0, 400, 0, 100, 0},
  };
  const int ncases = (int)(sizeof cases / sizeof cases[0]);
  printf(
      "perf79-bench (cpus=%lu, workers=%d, pairs=%d):\n"
      "  part1_off120_vis120:  base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%) vis_hits=%ld->%ld/%d off_done=%ld->%ld\n"
      "  part1_switch+scroll:  base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%)\n",
      (unsigned long)si.dwNumberOfProcessors, n_workers, PAIRS,
      m_p1_b, m_p1_o, m_p1_o - m_p1_b, (m_p1_o - m_p1_b) * 100.0 / m_p1_b,
      p1_base_hits, p1_opt_hits, VIS * PAIRS, p1_base_off, p1_opt_off,
      m_p1s_b, m_p1s_o, m_p1s_o - m_p1s_b, (m_p1s_o - m_p1s_b) * 100.0 / m_p1s_b);
  for (int ci = 0; ci < ncases; ci++) {
    const ShapeCase &c = cases[ci];
    WCHAR buf[256];
    size_t n = wcslen(c.text);
    memcpy(buf, c.text, (n + 1) * sizeof(WCHAR));
    // Warm up lazy probe (triggers at shape_calls >= 6 mono / >= 16 proportional) outside timed loop for steady-state cases.
    for (int w = 0; w < 16; w++) (void)mb_host_shape(buf, c.size, c.weight, c.style, s_out);
    double sb[PAIRS], so[PAIRS];
    static WCHAR dyn_bufs[256][192];
    for (int p = 0; p < PAIRS; p++) {
      for (int mode = 0; mode < 2; mode++) {
        bool opt = ((p + mode) & 1) != 0;
        if (c.kind == 3 && opt) {
          WinShapeFont *sf = win_shape_font_get(c.size, c.weight, c.style);
          if (sf) {
            for (int hp = 0; hp < WIN_HAN_PAGES; hp++) {
              free(sf->han_adv_pages[hp]);
              sf->han_adv_pages[hp] = NULL;
            }
            if (sf->pieces) memset(sf->pieces, 0, WIN_PIECE_SETS * 2 * sizeof(WinShapePiece));
          }
        }
        if (c.kind == 1) {
          for (int it = 0; it < c.iters; it++) {
            _snwprintf(dyn_bufs[it], 192,
                       L"int fn_%d_%d(int a%d, int b%d) { return (a%d != b%d) ? %d : %d; } // line %d",
                       p, it, it, it, it, it, it * 3, p + it, it);
          }
        } else if (c.kind == 2) {
          for (int it = 0; it < c.iters; it++) {
            _snwprintf(dyn_bufs[it], 192, L"%ls #%d_%d", buf, p, it);
          }
        } else if (c.kind == 3) {
          for (int it = 0; it < c.iters; it++) {
            _snwprintf(dyn_bufs[it], 192,
                       L"cold%d_%da unique%d_%db words%d_%dc never%d_%dd seen%d_%de before%d_%df in%d_%dg cache%d_%dh",
                       p, it, p, it, p, it, p, it, p, it, p, it, p, it, p, it);
          }
        }
        double t0 = now_ms(freq);
        for (int it = 0; it < c.iters; it++) {
          WCHAR *target = (c.kind != 0) ? dyn_bufs[it] : buf;
          if (opt) (void)mb_host_shape(target, c.size, c.weight, c.style, s_out);
          else (void)ref_mb_host_shape_dw(target, c.size, c.weight, c.style, s_out);
        }
        double elapsed = now_ms(freq) - t0;
        if (opt) so[p] = elapsed;
        else sb[p] = elapsed;
      }
    }
    double mb = median_of(sb, PAIRS), mo = median_of(so, PAIRS);
    printf("  part2_%-17s (%3dx): base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%)\n",
           c.name, c.iters, mb, mo, mo - mb, (mo - mb) * 100.0 / mb);
  }

  // Honest cold multi-font startup A/B (probe cost INCLUDED inside timed loop!): 20 distinct (size, weight, style)
  // combinations shaped cold 1x, 5x, and 30x each.
  const double cold_sizes[5] = {11.0, 13.0, 15.0, 17.0, 22.0};
  const int cold_weights[2] = {400, 600};
  const int cold_styles[2] = {0, 2};
  WCHAR cold_line[] = L"2m ago \x00B7 Office-Host-2 \x2014 Startup cold heading";
  WCHAR cold_code[] = L"const status = check_window_ready(cfg, 42);";
  const int cold_reps_list[3] = {1, 5, 30};
  for (int ri = 0; ri < 3; ri++) {
    int reps = cold_reps_list[ri];
    double cb[PAIRS], co[PAIRS];
    for (int p = 0; p < PAIRS; p++) {
      for (int mode = 0; mode < 2; mode++) {
        bool opt = ((p + mode) & 1) != 0;
        if (opt) win_shape_cache_clear();
        double t0 = now_ms(freq);
        for (int r = 0; r < reps; r++) {
          for (int si2 = 0; si2 < 5; si2++) {
            for (int wi2 = 0; wi2 < 2; wi2++) {
              for (int sti2 = 0; sti2 < 2; sti2++) {
                WCHAR *str = (cold_styles[sti2] & 2) ? cold_code : cold_line;
                if (opt) (void)mb_host_shape(str, cold_sizes[si2], cold_weights[wi2], cold_styles[sti2], s_out);
                else (void)ref_mb_host_shape_dw(str, cold_sizes[si2], cold_weights[wi2], cold_styles[sti2], s_out);
              }
            }
          }
        }
        double elapsed = now_ms(freq) - t0;
        if (opt) co[p] = elapsed;
        else cb[p] = elapsed;
      }
    }
    double mb = median_of(cb, PAIRS), mo = median_of(co, PAIRS);
    printf("  part2_cold_20fonts_%dx  (%3dx): base=%.2fms opt=%.2fms delta=%+.2fms (%+.1f%%)\n",
           reps, 20 * reps, mb, mo, mo - mb, (mo - mb) * 100.0 / mb);
  }
  fflush(stdout);
}

int main(void) {
  test_fine_math_and_reuse();
  test_fine_downsample_grow_bit_exact();
  test_ahead_single_phase_and_nonblocking();
  test_ahead_lookahead_pop_and_fg_flush();
  test_ahead_reenqueue_after_eviction();
  test_order_slot_o1_cleanup();
  test_color_probe_and_weight();
  test_measure_bounds_reorder_and_nogrow_parity();
  test_lazy_target_and_failure_zero();
  test_cross_phase_bounds_reuse();
  test_perf79_paint_promo();
  test_perf79_shape_parity();
  test_perf70_ab_bench();
  test_perf79_ab_bench();
  if (failed) return 1;
  printf("win_text: ok\n");
  return 0;
}
