// Tests only: Pion's slabs of the test process are on transparent huge pages. The client core's tests fill and free the
// same memory over and over, and with 4 KiB pages much of their time goes to page faults and TLB misses. No app or
// station does this: a process that lives long gives memory back in 4 KiB pages. Runs before the first slab is mapped,
// and does nothing where the kernel has no huge pages.
extern void pion_rt_enable_thp(void);

__attribute__((constructor)) static void test_huge_pages(void) {
    pion_rt_enable_thp();
}
