/* net.c's hn_wait on Windows, several threads waiting on one wake socket: a socket has one event at a time, so a wait
   that began later must not take the wake from one that began before, nor one that ended leave the others without it.
   Built and run on Windows (scripts/windows-checks.ts), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o net_wake_win_test.exe net_wake_win_test.c -lws2_32 -lbcrypt */
#include "net.c"

/* The shell answers nothing here but what a test says is done. */
void *sf_shell_start(const char *data_dir, hn_complete complete, void *ctx) { (void)data_dir; (void)complete; (void)ctx; return NULL; }
void sf_shell_call(const void *s, uint64_t id, const char *op, const uint8_t *json, size_t json_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes) {
  (void)s; (void)id; (void)op; (void)json; (void)json_len; (void)bytes; (void)bytes_len; (void)has_bytes;
}
uint8_t *sf_shell_call_sync(const void *s, const char *op, const uint8_t *json, size_t json_len, size_t *out_len) {
  (void)s; (void)op; (void)json; (void)json_len; *out_len = 0; return NULL;
}
void sf_free(uint8_t *ptr, size_t len) { (void)ptr; (void)len; }

static int failed = 0;
static void expect(int ok, const char *what) {
  printf("%s %s\n", ok ? "ok" : "FAIL", what);
  if (!ok) failed = 1;
}

static void pair(SOCKET out[2]) {
  SOCKET l = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  int n = sizeof a;
  bind(l, (struct sockaddr *)&a, sizeof a);
  listen(l, 1);
  getsockname(l, (struct sockaddr *)&a, &n);
  out[1] = socket(AF_INET, SOCK_STREAM, 0);
  connect(out[1], (struct sockaddr *)&a, sizeof a);
  out[0] = accept(l, NULL, NULL);
  closesocket(l);
}

struct waiter { hn_call call; hn_call *one; int wake, rc; int64_t deadline; HANDLE thread; };

static DWORD WINAPI wait_on(void *p) {
  struct waiter *w = p;
  w->rc = hn_wait(&w->one, 1, w->wake, w->deadline);
  return 0;
}

static int waiting(SOCKET s) {
  AcquireSRWLockShared(&wakes_lock);
  int n = 0;
  for (struct wake_watch *w = wakes; w; w = w->next) if (w->s == s) n = w->waiting;
  ReleaseSRWLockShared(&wakes_lock);
  return n;
}

static void begin(struct waiter *w, SOCKET wake, int already) {
  memset(w, 0, sizeof *w);
  w->call.done_event = CreateEventW(NULL, TRUE, FALSE, NULL);
  w->one = &w->call;
  w->wake = (int)wake;
  w->thread = CreateThread(NULL, 0, wait_on, w, 0, NULL);
  while (waiting(wake) != already + 1) SwitchToThread();
}

static void answer(struct waiter *w) {
  atomic_store(&w->call.done, 1);
  SetEvent(w->call.done_event);
}

/* (far less than the minute after which a wait looks again by itself) */
static int ended(struct waiter *w) { return WaitForSingleObject(w->thread, 20000) == WAIT_OBJECT_0; }

int main(void) {
  WSADATA data;
  WSAStartup(MAKEWORD(2, 2), &data);
  SOCKET s[2];
  struct waiter a, b, c;

  pair(s);
  begin(&a, s[0], 0);
  begin(&b, s[0], 1);
  begin(&c, s[0], 2);
  answer(&c);
  expect(ended(&c) && c.rc == 0, "the last to wait has its answer");
  expect(waiting(s[0]) == 2, "the two before wait on");
  send(s[1], "x", 1, 0);
  expect(ended(&a) && a.rc == HN_WOKEN, "a wake reaches the first to wait");
  expect(ended(&b) && b.rc == HN_WOKEN, "and the other");
  expect(waiting(s[0]) == 0 && !wakes, "nothing is kept of the socket after");
  expect(hn_wait(&a.one, 1, (int)s[0], 0) == HN_WOKEN, "one that begins after the wake has it too");

  /* a wake whose byte was read by another: no wake of a wait, which goes on, and has the next */
  char byte;
  recv(s[0], &byte, 1, 0);
  begin(&a, s[0], 0);
  AcquireSRWLockExclusive(&wakes_lock);
  WSASetEvent(wakes->event);
  ReleaseSRWLockExclusive(&wakes_lock);
  expect(WaitForSingleObject(a.thread, 200) == WAIT_TIMEOUT, "an event with nothing to read is no wake");
  closesocket(s[1]);
  expect(ended(&a) && a.rc == HN_WOKEN, "the other end closed is one");
  closesocket(s[0]);

  printf("%s\n", failed ? "failed" : "all passed");
  return failed;
}
