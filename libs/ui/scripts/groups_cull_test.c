// Unit tests for src/host/groups.h off-clip culling, whole-group bbox skip, and lens/segs/clip preservation.
//   cc -Wall -Wextra -Werror -I src/host scripts/groups_cull_test.c -lm -o out/groups_cull_test && out/groups_cull_test
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "groups.h"

static int failed;

#define CHECK(c, ...)                                                     \
  do {                                                                    \
    if (!(c)) {                                                           \
      fprintf(stderr, "%s:%d: failed: %s: ", __FILE__, __LINE__, #c);     \
      fprintf(stderr, __VA_ARGS__);                                       \
      fprintf(stderr, "\n");                                              \
      failed = 1;                                                         \
    }                                                                     \
  } while (0)

static void init_inst(double *e, double x, double y, double w, double h, double kind) {
  memset(e, 0, sizeof(double) * MB_GROUP_INST);
  e[0] = x;
  e[1] = y;
  e[2] = w;
  e[3] = h;
  e[5] = kind;
  e[8] = 1.0;
  e[11] = 1.0;
  e[16] = -1e6;
  e[17] = -1e6;
  e[18] = 1e6;
  e[19] = 1e6;
}

static void init_head(double *h, int32_t gid, int32_t first, int32_t n, double dx, double dy,
                      double c0, double c1, double c2, double c3) {
  memset(h, 0, sizeof(double) * MB_GROUP_INST);
  h[0] = dx;
  h[1] = dy;
  h[5] = MB_GROUP_HEAD;
  h[12] = (double)gid;
  h[13] = (double)first;
  h[14] = (double)n;
  h[16] = c0;
  h[17] = c1;
  h[18] = c2;
  h[19] = c3;
}

int main(void) {
  // 1) ListRiding nested groups: off-clip rows skipped in O(1), partially visible row compacted,
  //    visible row kept bit-for-bit, scrolling brings off-clip rows back identically.
  {
    double row0[3 * MB_GROUP_INST], row1[3 * MB_GROUP_INST], row2[3 * MB_GROUP_INST];
    double m3[3] = {0, 0, 0};
    // Row 0: y in [-200, -180] (above clip [0, 0, 400, 300])
    for (int i = 0; i < 3; i++) init_inst(row0 + i * MB_GROUP_INST, 10 + i * 20, -200, 12, 16, 1.0);
    // Row 1: 3 instances — one above clip (-50), one inside (100), one below clip (350)
    init_inst(row1 + 0 * MB_GROUP_INST, 10, -50, 12, 16, 1.0);
    init_inst(row1 + 1 * MB_GROUP_INST, 10, 100, 12, 16, 1.0);
    init_inst(row1 + 2 * MB_GROUP_INST, 10, 350, 12, 16, 1.0);
    // Row 2: y in [500, 520] (below clip)
    for (int i = 0; i < 3; i++) init_inst(row2 + i * MB_GROUP_INST, 10 + i * 20, 500, 12, 16, 0.0);

    mb_host_group_set(10, row0, m3, 3);
    mb_host_group_set(11, row1, m3, 3);
    mb_host_group_set(12, row2, m3, 3);

    mb_group *g10 = mb_group_find(10);
    CHECK(g10 && g10->all_cullable == 1, "leaf glyph group must be all_cullable");

    double list_heads[3 * MB_GROUP_INST];
    init_head(list_heads + 0 * MB_GROUP_INST, 10, 0, 3, 0, 0, 0, 0, 0, 0);
    init_head(list_heads + 1 * MB_GROUP_INST, 11, 0, 3, 0, 0, 0, 0, 0, 0);
    init_head(list_heads + 2 * MB_GROUP_INST, 12, 0, 3, 0, 0, 0, 0, 0, 0);
    mb_host_group_set(20, list_heads, m3, 3);

    double frame[9 * MB_GROUP_INST];
    memset(frame, 0, sizeof frame);
    init_head(frame, 20, 0, 9, 0.0, 0.0, 0.0, 0.0, 400.0, 300.0);
    float out[9 * MB_GROUP_INST];
    int32_t n = mb_groups_floats(out, frame, 9);
    CHECK(n == 1, "expected 1 visible instance, got %d", n);
    CHECK(fabsf(out[1] - 100.0f) < 1e-5f, "expected y=100, got %f", out[1]);

    // Scroll dy = -450 so row 2 (y=500 -> 50) enters viewport and row 1 (y=100 -> -350) leaves
    init_head(frame, 20, 0, 9, 0.0, -450.0, 0.0, 0.0, 400.0, 300.0);
    n = mb_groups_floats(out, frame, 9);
    CHECK(n == 3, "expected 3 visible instances after scroll, got %d", n);
    CHECK(fabsf(out[1] - 50.0f) < 1e-5f, "expected scrolled y=50, got %f", out[1]);

    mb_host_group_drop(20);
    mb_host_group_drop(12);
    mb_host_group_drop(11);
    mb_host_group_drop(10);
  }

  // 2) Preservation invariants: kind 4 (image/view/stream), 5/6 (glass), 7 (adaptive), 8 (lens + children),
  //    9 (hole), 12 (shape segs payload), rotated (e[32]!=0), adaptive/tail (e[23]!=0), soft-fade (e[53..59]!=0)
  //    MUST NEVER be culled even when far outside clip.
  {
    double frame[14 * MB_GROUP_INST];
    // 0: kind 4 image off-clip
    init_inst(frame + 0 * MB_GROUP_INST, 10, 900, 40, 40, 4.0);
    frame[0 * MB_GROUP_INST + 16] = 0; frame[0 * MB_GROUP_INST + 17] = 0;
    frame[0 * MB_GROUP_INST + 18] = 100; frame[0 * MB_GROUP_INST + 19] = 100;
    frame[0 * MB_GROUP_INST + 20] = 5.0;
    // 1: kind 5 glass off-clip
    init_inst(frame + 1 * MB_GROUP_INST, 10, 900, 40, 40, 5.0);
    frame[1 * MB_GROUP_INST + 17] = 0; frame[1 * MB_GROUP_INST + 19] = 100; frame[1 * MB_GROUP_INST + 20] = -1.0;
    // 2: kind 6 liquid glass off-clip
    init_inst(frame + 2 * MB_GROUP_INST, 10, 900, 40, 40, 6.0);
    frame[2 * MB_GROUP_INST + 17] = 0; frame[2 * MB_GROUP_INST + 19] = 100; frame[2 * MB_GROUP_INST + 20] = -2.0;
    // 3: kind 7 adaptive glyph off-clip
    init_inst(frame + 3 * MB_GROUP_INST, 10, 900, 10, 12, 7.0);
    frame[3 * MB_GROUP_INST + 17] = 0; frame[3 * MB_GROUP_INST + 19] = 100;
    // 4: kind 8 lens (child_n = 2) + 5, 6: two off-clip glyph children (MUST be kept!)
    init_inst(frame + 4 * MB_GROUP_INST, 10, 900, 40, 40, 8.0);
    frame[4 * MB_GROUP_INST + 12] = 2.0;
    frame[4 * MB_GROUP_INST + 17] = 0; frame[4 * MB_GROUP_INST + 19] = 100;
    init_inst(frame + 5 * MB_GROUP_INST, 10, 900, 10, 10, 1.0);
    frame[5 * MB_GROUP_INST + 17] = 0; frame[5 * MB_GROUP_INST + 19] = 100;
    init_inst(frame + 6 * MB_GROUP_INST, 10, 900, 10, 10, 0.0);
    frame[6 * MB_GROUP_INST + 17] = 0; frame[6 * MB_GROUP_INST + 19] = 100;
    // 7: off-clip glyph AFTER lens children — MUST be culled!
    init_inst(frame + 7 * MB_GROUP_INST, 10, 900, 10, 10, 1.0);
    frame[7 * MB_GROUP_INST + 17] = 0; frame[7 * MB_GROUP_INST + 19] = 100;
    // 8: kind 9 native hole off-clip
    init_inst(frame + 8 * MB_GROUP_INST, 10, 900, 40, 40, 9.0);
    frame[8 * MB_GROUP_INST + 17] = 0; frame[8 * MB_GROUP_INST + 19] = 100;
    // 9: rotated rect off-clip
    init_inst(frame + 9 * MB_GROUP_INST, 10, 900, 40, 40, 0.0);
    frame[9 * MB_GROUP_INST + 17] = 0; frame[9 * MB_GROUP_INST + 19] = 100; frame[9 * MB_GROUP_INST + 32] = 0.5;
    // 10: tail_05 rect off-clip (e[23] < 0)
    init_inst(frame + 10 * MB_GROUP_INST, 10, 900, 40, 40, 0.0);
    frame[10 * MB_GROUP_INST + 17] = 0; frame[10 * MB_GROUP_INST + 19] = 100; frame[10 * MB_GROUP_INST + 23] = -1.0;
    // 11: soft-fade rect off-clip (e[55] > 0)
    init_inst(frame + 11 * MB_GROUP_INST, 10, 900, 40, 40, 0.0);
    frame[11 * MB_GROUP_INST + 17] = 0; frame[11 * MB_GROUP_INST + 19] = 100; frame[11 * MB_GROUP_INST + 55] = 8.0;
    // 12: kind 11 off-clip band (culled) + 13: kind 12 trailing segs payload (NEVER culled!)
    init_inst(frame + 12 * MB_GROUP_INST, 10, 900, 40, 40, 11.0);
    frame[12 * MB_GROUP_INST + 17] = 0; frame[12 * MB_GROUP_INST + 19] = 100;
    init_inst(frame + 13 * MB_GROUP_INST, 0, 0, 0, 0, 12.0);
    frame[13 * MB_GROUP_INST + 17] = 0; frame[13 * MB_GROUP_INST + 19] = 0;

    float out[14 * MB_GROUP_INST];
    int32_t n = mb_groups_floats(out, frame, 14);
    CHECK(n == 12, "expected 12 kept (only indices 7 and 12 culled), got %d", n);
    CHECK((int)(out[11 * MB_GROUP_INST + 5] + 0.5f) == 12, "trailing kind 12 payload must survive");
  }

  // 3) Safety margin, shadow blur grow, rounded vs square inverted clips, outer clips, and NaN safety.
  {
    double frame[9 * MB_GROUP_INST];
    // 0: glyph at y=101.5 with clip y1=100 (within 2pt margin -> KEPT)
    init_inst(frame + 0 * MB_GROUP_INST, 10, 101.5, 10, 10, 1.0);
    frame[0 * MB_GROUP_INST + 16] = 0; frame[0 * MB_GROUP_INST + 17] = 0;
    frame[0 * MB_GROUP_INST + 18] = 100; frame[0 * MB_GROUP_INST + 19] = 100;
    // 1: glyph at y=102.5 with clip y1=100 (outside 2pt margin -> CULLED)
    init_inst(frame + 1 * MB_GROUP_INST, 10, 102.5, 10, 10, 1.0);
    frame[1 * MB_GROUP_INST + 16] = 0; frame[1 * MB_GROUP_INST + 17] = 0;
    frame[1 * MB_GROUP_INST + 18] = 100; frame[1 * MB_GROUP_INST + 19] = 100;
    // 2: shadow (kind 2) at y=120 with blur=10 -> grow=32 -> qy0=88 inside clip y1=100 -> KEPT
    init_inst(frame + 2 * MB_GROUP_INST, 10, 120, 40, 20, 2.0);
    frame[2 * MB_GROUP_INST + 7] = 10.0;
    frame[2 * MB_GROUP_INST + 16] = 0; frame[2 * MB_GROUP_INST + 17] = 0;
    frame[2 * MB_GROUP_INST + 18] = 100; frame[2 * MB_GROUP_INST + 19] = 100;
    // 3: shadow (kind 2) at y=140 with blur=10 -> grow=32 -> qy0=108 > 102 -> CULLED
    init_inst(frame + 3 * MB_GROUP_INST, 10, 140, 40, 20, 2.0);
    frame[3 * MB_GROUP_INST + 7] = 10.0;
    frame[3 * MB_GROUP_INST + 16] = 0; frame[3 * MB_GROUP_INST + 17] = 0;
    frame[3 * MB_GROUP_INST + 18] = 100; frame[3 * MB_GROUP_INST + 19] = 100;
    // 4: inverted SQUARE clip (c1=100, c3=50) -> CULLED even though rect covers y=100
    init_inst(frame + 4 * MB_GROUP_INST, 10, 90, 20, 20, 0.0);
    frame[4 * MB_GROUP_INST + 16] = 0; frame[4 * MB_GROUP_INST + 17] = 100;
    frame[4 * MB_GROUP_INST + 18] = 100; frame[4 * MB_GROUP_INST + 19] = 50;
    // 5: inverted ROUNDED clip (rc>0, c1=100, c3=50) touching c1=100 -> KEPT (corner.sl clamps hs>=0)
    init_inst(frame + 5 * MB_GROUP_INST, 10, 90, 20, 20, 0.0);
    frame[5 * MB_GROUP_INST + 16] = 0; frame[5 * MB_GROUP_INST + 17] = 100;
    frame[5 * MB_GROUP_INST + 18] = 100; frame[5 * MB_GROUP_INST + 19] = 50;
    frame[5 * MB_GROUP_INST + 24] = 8.0;
    // 6: active outer clip (orc>0) rejecting rect inside primary clip -> CULLED
    init_inst(frame + 6 * MB_GROUP_INST, 10, 10, 20, 20, 0.0);
    frame[6 * MB_GROUP_INST + 16] = 0; frame[6 * MB_GROUP_INST + 17] = 0;
    frame[6 * MB_GROUP_INST + 18] = 100; frame[6 * MB_GROUP_INST + 19] = 100;
    frame[6 * MB_GROUP_INST + 40] = 200; frame[6 * MB_GROUP_INST + 41] = 200;
    frame[6 * MB_GROUP_INST + 42] = 300; frame[6 * MB_GROUP_INST + 43] = 300;
    frame[6 * MB_GROUP_INST + 44] = 8.0;
    // 7: INACTIVE outer clip (orc==0) with far coords -> KEPT (shader ignores oclip when orc==0)
    init_inst(frame + 7 * MB_GROUP_INST, 10, 10, 20, 20, 0.0);
    frame[7 * MB_GROUP_INST + 16] = 0; frame[7 * MB_GROUP_INST + 17] = 0;
    frame[7 * MB_GROUP_INST + 18] = 100; frame[7 * MB_GROUP_INST + 19] = 100;
    frame[7 * MB_GROUP_INST + 40] = 200; frame[7 * MB_GROUP_INST + 41] = 200;
    frame[7 * MB_GROUP_INST + 42] = 300; frame[7 * MB_GROUP_INST + 43] = 300;
    // 8: NaN coordinate -> never falsely culled
    init_inst(frame + 8 * MB_GROUP_INST, NAN, 10, 20, 20, 0.0);
    frame[8 * MB_GROUP_INST + 16] = 0; frame[8 * MB_GROUP_INST + 17] = 0;
    frame[8 * MB_GROUP_INST + 18] = 100; frame[8 * MB_GROUP_INST + 19] = 100;

    float out[9 * MB_GROUP_INST];
    int32_t n = mb_groups_floats(out, frame, 9);
    CHECK(n == 5, "expected 5 kept (indices 0, 2, 5, 7, 8), got %d", n);
  }

  // 4) Lens inside a group followed by missing group: lens child placeholders preserved, lens_rem stays synchronized.
  {
    double g_lens[2 * MB_GROUP_INST];
    double m2[2] = {0, 0};
    init_inst(g_lens + 0 * MB_GROUP_INST, 10, 10, 40, 40, 8.0);
    g_lens[0 * MB_GROUP_INST + 12] = 2.0; // expects 2 children (1 in this group + 1 from next)
    init_inst(g_lens + 1 * MB_GROUP_INST, 10, 900, 10, 10, 1.0);
    g_lens[1 * MB_GROUP_INST + 17] = 0; g_lens[1 * MB_GROUP_INST + 19] = 100;
    mb_host_group_set(30, g_lens, m2, 2);

    double frame[4 * MB_GROUP_INST];
    memset(frame, 0, sizeof frame);
    init_head(frame + 0 * MB_GROUP_INST, 30, 0, 2, 0, 0, 0, 0, 100, 100);
    init_head(frame + 2 * MB_GROUP_INST, 9999, 0, 1, 0, 0, 0, 0, 100, 100); // missing group supplies 2nd lens child
    init_inst(frame + 3 * MB_GROUP_INST, 10, 900, 10, 10, 1.0); // after lens -> culled!
    frame[3 * MB_GROUP_INST + 17] = 0; frame[3 * MB_GROUP_INST + 19] = 100;

    float out[4 * MB_GROUP_INST];
    int32_t n = mb_groups_floats(out, frame, 4);
    CHECK(n == 3, "expected 3 (lens + 2 children, trailing off-clip culled), got %d", n);
    mb_host_group_drop(30);
  }

  if (failed) return 1;
  printf("groups_cull_test: ok\n");
  return 0;
}
