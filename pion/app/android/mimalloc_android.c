// mimalloc for the Android app (scripts/android.sh's mimalloc_obj compiles this, -I<mimalloc>/include -I<mimalloc>/src):
// its one-file build, src/static.c, as it is, with no raw system call left in what it reaches.
//
// Where <sys/syscall.h> names them, mimalloc's src/prim/unix/prim.c makes some calls as syscall(SYS_…) rather than
// libc's (open, read, close and access: "to allow for libraries that override open/read/close", its issue #713).
// Android's seccomp filter for apps does not take all of them: x86_64 has SYS_open and SYS_access, bionic itself
// calls openat and faccessat, and a raw access(2) killed kitdemo on CI's x86_64 emulator as mimalloc counted the NUMA
// nodes from the GL thread ("Fatal signal 31 (SIGSYS), code 1 (SYS_SECCOMP), syscall 21", an Android host run
// 42940454386). arm64 never had SYS_open or SYS_access, so it took libc's all along. Without the names here,
// prim.c takes libc's on every ABI (open, read, close, access), and its stubs for the rest: the current thread's
// NUMA node 0 (SYS_getcpu; asked only where more than one node shows) and no NUMA binding of huge OS pages
// (SYS_mbind; huge OS pages are reserved only when asked, and nothing asks). Its random bytes are arc4random_buf on
// Android, never SYS_getrandom. <sys/syscall.h> is guarded, so prim.c's own include of it brings none back.
#include <sys/syscall.h>
#undef SYS_open
#undef SYS_read
#undef SYS_close
#undef SYS_access
#undef SYS_getcpu
#undef SYS_mbind
#undef SYS_getrandom

#include "static.c"

// Android Cloud Trace caught core.held turns stalling in D-state on lock_mm_and_find_vma.
// mimalloc 2.1.7 defaults to purge_delay=10ms and arena_purge_mult=10 (100ms for arenas).
// Keep purge_decommits=1 (MADV_DONTNEED) because MADV_FREE leaves pages in RSS and misleads lmkd.
// Set purge_delay=500 and arena_purge_mult=2 (1000ms for arenas, instead of 5000ms).
// Active bursts avoid refaults. Idle memory returns to the OS after about 1 to 2.5s.
//
// arena.c extends purge_expire by delay/10 (100ms) on each segment free.
// That keeps bursts warm and explains why idle reclaim can take past 1.2s after many frees.
// mi_option_set writes INITIALIZED into options[] without TLS or CRT calls.
// It wins whether it runs before or after _mi_process_init.
// Clang -O3 folds it into options[], and static keeps it out of dynamic exports.
static __attribute__((constructor, used)) void stillfail_mimalloc_android_init(void) {
  mi_option_set(mi_option_purge_delay, 500);
  mi_option_set(mi_option_arena_purge_mult, 2);
}
