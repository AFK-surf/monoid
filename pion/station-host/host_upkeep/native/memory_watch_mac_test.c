// Test-only translation unit exercising the real macOS `hu_mac_cb` + `hu_file_watch_drain_paths`
// without creating FSEventStreams or colliding with production symbols.
#ifdef __APPLE__
#define host_socketpair mw_mac_test_socketpair
#define hu_memory_watch mw_mac_test_memory_watch
#define hu_memory_clear mw_mac_test_memory_clear
#define hu_memory_unwatch mw_mac_test_memory_unwatch
#define hu_file_watch_open mw_mac_test_file_watch_open
#define hu_file_watch_max_watches mw_mac_test_file_watch_max_watches
#define hu_file_watch_add_root mw_mac_test_file_watch_add_root
#define hu_file_watch_add mw_mac_test_file_watch_add
#define hu_file_watch_rm mw_mac_test_file_watch_rm
#define hu_file_watch_drain_paths mw_mac_test_file_watch_drain_paths
#define hu_file_watch_drain mw_mac_test_file_watch_drain
#define hu_file_watch_close mw_mac_test_file_watch_close
#define hu_file_watch_wake_open mw_mac_test_file_watch_wake_open
#define hu_file_watch_wake_signal mw_mac_test_file_watch_wake_signal
#define hu_file_watch_wake_drain mw_mac_test_file_watch_wake_drain
#define hu_path_is_remote_fs mw_mac_test_path_is_remote_fs
#define hu_probe_dir_err mw_mac_test_probe_dir_err
#define hu_probe_file_read_err mw_mac_test_probe_file_read_err

static int mw_mac_test_socketpair(int *rd, int *wr, int nonblock) {
  (void)nonblock;
  *rd = -1;
  *wr = -1;
  return 0;
}

#include "memory_watch.c"

static void mw_test_reset(hu_mac_hub *h) {
  for (size_t i = 0; i < h->q_count; i++) free(h->q[(h->q_head + i) % HU_MAC_Q_CAP].rel);
  h->q_head = 0; h->q_count = 0; h->q_bytes = 0; h->overflow = 0;
}

static void mw_test_fire(hu_mac_stream *s, const char *path, FSEventStreamEventFlags flag) {
  const char *paths[1] = { path };
  FSEventStreamEventFlags fl[1] = { flag };
  FSEventStreamEventId ids[1] = { 1 };
  hu_mac_cb(NULL, s, 1, (void *)paths, fl, ids);
}

static const char *mw_test_nth_path(const char *buf, int n) {
  const char *p = buf;
  for (int i = 0; i < n; i++) p += strlen(p) + 1;
  return p;
}

int hu_test_mac_cb_suite(void) {
  int ok = 1;
  hu_mac_hub h;
  memset(&h, 0, sizeof(h));
  h.rd = -1; h.wr = -1;
  pthread_mutex_init(&h.mu, NULL);
  pthread_mutex_lock(&hu_mac_mu);
  hu_mac_hub *saved = hu_mac_g_hub;
  hu_mac_g_hub = &h;
  pthread_mutex_unlock(&hu_mac_mu);

  int wds[16], flags[16], ov = 0, n = 0;
  char pbuf[2048];
#define DRAIN() (memset(pbuf, 0, sizeof(pbuf)), ov = 0, n = mw_mac_test_file_watch_drain_paths(-1, wds, flags, 16, pbuf, (int)sizeof(pbuf), &ov))
#define CHECK(cond) do { if (!(cond)) { ok = 0; goto done; } } while (0)

  // 1. Reverse firmlink: /System/Volumes/Data/Users/alice watching /Users/alice/...
  hu_mac_stream s_rev;
  memset(&s_rev, 0, sizeof(s_rev));
  s_rev.hub = &h; s_rev.wd = 10; s_rev.is_home = 1;
  s_rev.dir = strdup("/System/Volumes/Data/Users/alice");
  s_rev.dir_len = strlen(s_rev.dir);

  mw_test_fire(&s_rev, "/Users/alice/proj", kFSEventStreamEventFlagMustScanSubDirs);
  DRAIN();
  CHECK(ov == 0 && n == 1 && wds[0] == 10 && flags[0] == 8 && strcmp(mw_test_nth_path(pbuf, 0), "proj") == 0);

  // 1 -> 8 -> 1 on same path must not coalesce away flag 8.
  mw_test_fire(&s_rev, "/Users/alice/proj", 0);
  mw_test_fire(&s_rev, "/Users/alice/proj", kFSEventStreamEventFlagMustScanSubDirs);
  mw_test_fire(&s_rev, "/Users/alice/proj", 0);
  DRAIN();
  CHECK(ov == 0 && n == 3 && flags[0] == 1 && flags[1] == 8 && flags[2] == 1);
  CHECK(strcmp(mw_test_nth_path(pbuf, 1), "proj") == 0);

  // Physical path direct match.
  mw_test_fire(&s_rev, "/System/Volumes/Data/Users/alice/a.txt", 0);
  DRAIN();
  CHECK(ov == 0 && n == 1 && flags[0] == 1 && strcmp(mw_test_nth_path(pbuf, 0), "a.txt") == 0);

  // Prefix boundary and case sensitivity.
  mw_test_fire(&s_rev, "/Users/alice2/proj", kFSEventStreamEventFlagMustScanSubDirs);
  mw_test_fire(&s_rev, "/Users/ALICE/proj", 0);
  DRAIN();
  CHECK(ov == 0 && n == 0);

  // Empty root MustScanSubDirs, UserDropped, KernelDropped set overflow=1.
  mw_test_fire(&s_rev, "/Users/alice/", kFSEventStreamEventFlagMustScanSubDirs);
  DRAIN();
  CHECK(ov == 1 && n == 0);

  mw_test_fire(&s_rev, "/Users/alice/proj", kFSEventStreamEventFlagUserDropped);
  DRAIN();
  CHECK(ov == 1 && n == 0);

  mw_test_fire(&s_rev, "/Users/alice/proj", kFSEventStreamEventFlagKernelDropped);
  DRAIN();
  CHECK(ov == 1 && n == 0);

  // Noise dir on MustScanSubDirs filtered cleanly.
  mw_test_fire(&s_rev, "/Users/alice/proj/node_modules", kFSEventStreamEventFlagMustScanSubDirs);
  DRAIN();
  CHECK(ov == 0 && n == 0);
  free(s_rev.dir);

  // 2. Forward firmlink: /Users/alice watching /System/Volumes/Data/Users/alice/...
  hu_mac_stream s_fwd;
  memset(&s_fwd, 0, sizeof(s_fwd));
  s_fwd.hub = &h; s_fwd.wd = 11; s_fwd.is_home = 1;
  s_fwd.dir = strdup("/Users/alice");
  s_fwd.dir_len = strlen(s_fwd.dir);
  mw_test_fire(&s_fwd, "/System/Volumes/Data/Users/alice/deep", kFSEventStreamEventFlagMustScanSubDirs);
  DRAIN();
  CHECK(ov == 0 && n == 1 && wds[0] == 11 && flags[0] == 8 && strcmp(mw_test_nth_path(pbuf, 0), "deep") == 0);
  free(s_fwd.dir);

  // 3. Root `/` stream normalizes firmlinked paths and preserves non-firmlink `/System/Volumes/Data/Users2/...`.
  hu_mac_stream s_root;
  memset(&s_root, 0, sizeof(s_root));
  s_root.hub = &h; s_root.wd = 12;
  s_root.dir = strdup("/");
  s_root.dir_len = 1;
  mw_test_fire(&s_root, "/System/Volumes/Data/Users/alice/x.txt", 0);
  mw_test_fire(&s_root, "/System/Volumes/Data/Users2/bob/y.txt", 0);
  DRAIN();
  CHECK(ov == 0 && n == 2);
  CHECK(flags[0] == 1 && strcmp(mw_test_nth_path(pbuf, 0), "Users/alice/x.txt") == 0);
  CHECK(flags[1] == 1 && strcmp(mw_test_nth_path(pbuf, 1), "System/Volumes/Data/Users2/bob/y.txt") == 0);
  free(s_root.dir);

  // 4. is_data emits only config.json with flag 1 and overflow=0.
  hu_mac_stream s_data;
  memset(&s_data, 0, sizeof(s_data));
  s_data.hub = &h; s_data.wd = 13; s_data.is_data = 1;
  s_data.dir = strdup("/Users/alice/.stillfail");
  s_data.dir_len = strlen(s_data.dir);
  mw_test_fire(&s_data, "/Users/alice/.stillfail/sessions/s1", kFSEventStreamEventFlagMustScanSubDirs);
  mw_test_fire(&s_data, "/Users/alice/.stillfail/sessions/s2", kFSEventStreamEventFlagUserDropped);
  DRAIN();
  CHECK(ov == 0 && n == 1 && wds[0] == 13 && flags[0] == 1 && strcmp(mw_test_nth_path(pbuf, 0), "config.json") == 0);
  free(s_data.dir);

done:
#undef DRAIN
#undef CHECK
  mw_test_reset(&h);
  pthread_mutex_lock(&hu_mac_mu);
  hu_mac_g_hub = saved;
  pthread_mutex_unlock(&hu_mac_mu);
  pthread_mutex_destroy(&h.mu);
  return ok;
}
#else
int hu_test_mac_cb_suite(void) { return 1; }
#endif
