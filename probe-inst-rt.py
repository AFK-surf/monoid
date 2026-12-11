import sys

path = sys.argv[1]
src = open(path, "r", encoding="utf-8").read()

helper = r'''
static PION_NOINLINE void probe_trap(const char *msg, uint32_t cls, void *p1, void *p2) {
    fprintf(stderr, "PROBE_TRAP: %s cls=%u p1=%p p2=%p\n", msg, cls, p1, p2);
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
