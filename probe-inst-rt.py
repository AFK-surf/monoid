import sys

path = sys.argv[1]
src = open(path, "r", encoding="utf-8").read()

helper = r'''
typedef struct {
    void *ptr;
    const char *where;
    uint16_t type_tag;
    uint16_t flags;
    void *drop_fn;
    uint16_t nframes;
    void *bt[12];
} ProbeFreeRec;
static _Thread_local ProbeFreeRec g_probe_ring[512];
static _Thread_local uint32_t g_probe_idx = 0;

static PION_NOINLINE void probe_trap(const char *msg, uint32_t cls, void *p1, void *p2) {
    PionHeader *h = (PionHeader *)p1;
    fprintf(stderr, "PROBE_TRAP: %s cls=%u p1=%p p2=%p probe_trap=%p\n",
            msg, cls, p1, p2, (void *)&probe_trap);
    if (p1 && (uintptr_t)p1 >= 0x10000ULL) {
        fprintf(stderr, "PROBE_HDR: owner_tid=%u local_rc=%u type_tag=%u flags=0x%x drop_fn=%p\n",
                h->owner_tid, h->local_rc, (unsigned)h->type_tag, (unsigned)h->flags, (void *)h->drop_fn);
    }
#ifdef _WIN32
    void *cur_bt[24];
    USHORT n = CaptureStackBackTrace(0, 24, cur_bt, NULL);
    fprintf(stderr, "PROBE_SECOND_BT (%u frames):", (unsigned)n);
    for (USHORT i = 0; i < n; i++) fprintf(stderr, " %p", cur_bt[i]);
    fprintf(stderr, "\n");
#endif
    for (uint32_t k = 0; k < 512; k++) {
        uint32_t idx = (g_probe_idx - 1u - k) & 511u;
        if (g_probe_ring[idx].ptr == p1) {
            fprintf(stderr, "PROBE_FIRST_FREE[%u]: where=%s type_tag=%u flags=0x%x drop_fn=%p bt(%u):",
                    k, g_probe_ring[idx].where ? g_probe_ring[idx].where : "?",
                    (unsigned)g_probe_ring[idx].type_tag, (unsigned)g_probe_ring[idx].flags,
                    g_probe_ring[idx].drop_fn, (unsigned)g_probe_ring[idx].nframes);
            for (uint16_t j = 0; j < g_probe_ring[idx].nframes; j++) {
                fprintf(stderr, " %p", g_probe_ring[idx].bt[j]);
            }
            fprintf(stderr, "\n");
            break;
        }
    }
    fflush(stderr);
    *(volatile int *)(uintptr_t)0xdead0001 = 1;
}
static inline int probe_bad_ptr(void *p) {
    uintptr_t u = (uintptr_t)p;
    return (u != 0u) && ((u & 7u) != 0u || u < 0x10000ULL);
}
static inline void probe_check_push(PionSlabTLS *s, uint32_t cls, void *ptr, const char *where) {
    if (cls != 5u) return;
    if (probe_bad_ptr(ptr)) probe_trap("bad_ptr_on_push", cls, ptr, NULL);
    void *cur = s->local_free[cls];
    for (int i = 0; cur && i < 2048; i++) {
        if (cur == ptr) probe_trap(where, cls, ptr, cur);
        if (probe_bad_ptr(cur)) probe_trap("bad_list_on_push", cls, ptr, cur);
        cur = pion_slab_get_next(cur);
    }
    ProbeFreeRec *rec = &g_probe_ring[g_probe_idx++ & 511u];
    PionHeader *h = (PionHeader *)ptr;
    rec->ptr = ptr;
    rec->where = where;
    rec->type_tag = h->type_tag;
    rec->flags = h->flags;
    rec->drop_fn = (void *)h->drop_fn;
#ifdef _WIN32
    rec->nframes = (uint16_t)CaptureStackBackTrace(0, 12, rec->bt, NULL);
#else
    rec->nframes = 0;
#endif
}
static inline void probe_check_pop(PionSlabTLS *s, uint32_t cls, void *hdr, const char *where) {
    if (cls != 5u) return;
    if (probe_bad_ptr(hdr)) probe_trap(where, cls, hdr, NULL);
    void *nxt = pion_slab_get_next(hdr);
    if (probe_bad_ptr(nxt)) probe_trap(where, cls, hdr, nxt);
}
'''

anchor = "static inline void pion_slab_set_list_next(void *head, void *next) {\n    memcpy((char *)head + sizeof(void *), &next, sizeof(next));\n}\n"
assert anchor in src, "anchor not found"
src = src.replace(anchor, anchor + helper, 1)

# 1. pion_slab_raw_free
old1 = "            pion_slab_set_next(ptr, s->local_free[cls]);\n            s->local_free[cls] = ptr;"
new1 = "            probe_check_push(s, cls, ptr, \"DOUBLE_FREE_raw_free\");\n            pion_slab_set_next(ptr, s->local_free[cls]);\n            s->local_free[cls] = ptr;"
assert old1 in src, "old1 not found"
src = src.replace(old1, new1, 1)

# 2. pion_destroy_free_slow
old2 = "            pion_slab_set_next(hdr, s->local_free[cls]);\n            s->local_free[cls] = hdr;"
new2 = "            probe_check_push(s, cls, hdr, \"DOUBLE_FREE_destroy_free_slow\");\n            pion_slab_set_next(hdr, s->local_free[cls]);\n            s->local_free[cls] = hdr;"
assert old2 in src, "old2 not found"
src = src.replace(old2, new2, 1)

# 3. pion_arr_drop_mt
old3 = "                    pion_slab_set_next(h, s->local_free[cls]);\n                    s->local_free[cls] = h;"
new3 = "                    probe_check_push(s, cls, h, \"DOUBLE_FREE_arr_drop_mt\");\n                    pion_slab_set_next(h, s->local_free[cls]);\n                    s->local_free[cls] = h;"
assert old3 in src, "old3 not found"
src = src.replace(old3, new3, 1)

# 4. pion_alloc_mt_slab
old4 = "        if (__builtin_expect(hdr != NULL, 1)) {\n            s->local_free[cls] = pion_slab_get_next(hdr);"
new4 = "        if (__builtin_expect(hdr != NULL, 1)) {\n            probe_check_pop(s, cls, hdr, \"BAD_NEXT_alloc_mt_slab\");\n            s->local_free[cls] = pion_slab_get_next(hdr);"
assert old4 in src, "old4 not found"
src = src.replace(old4, new4, 1)

# 5. pion_slab_raw_alloc
old5 = "        if (__builtin_expect(node != NULL, 1)) {\n            s->local_free[cls] = pion_slab_get_next(node);"
new5 = "        if (__builtin_expect(node != NULL, 1)) {\n            probe_check_pop(s, cls, node, \"BAD_NEXT_slab_raw_alloc\");\n            s->local_free[cls] = pion_slab_get_next(node);"
assert old5 in src, "old5 not found"
src = src.replace(old5, new5, 1)

open(path, "w", encoding="utf-8").write(src)
print("Instrumented OK:", path)
