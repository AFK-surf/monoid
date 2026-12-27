/* What the station reads of a runner's connection on Windows, called as Pion calls it (rig_downgrade.pion's `extern "C"`:
   an int64_t back, which a C function returning 32 bits does not give). Built and run on Windows (pipeline.yml's
   ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o runner_socket_win_test.exe runner_socket_win_test.c -lws2_32 -ladvapi32 */
#include "runner_socket.c"

/* (the lock at its end calls them: none taken here) */
int sqlite3_open(const char *f, sqlite3 **db) { (void)f; (void)db; return 1; }
int sqlite3_close(sqlite3 *db) { (void)db; return 0; }
int sqlite3_exec(sqlite3 *db, const char *q, int (*cb)(void *, int, char **, char **), void *a, char **e) {
    (void)db; (void)q; (void)cb; (void)a; (void)e;
    return 1;
}
int sqlite3_busy_handler(sqlite3 *db, int (*h)(void *, int), void *a) { (void)db; (void)h; (void)a; return 1; }
int sqlite3_auto_extension(void (*f)(void)) { (void)f; return 1; }
int sqlite3_cancel_auto_extension(void (*f)(void)) { (void)f; return 0; }

/* (volatile: called by this type and by nothing the compiler knows of the function) */
typedef int64_t (*read_fn)(int fd, char *buf, int64_t cap, int64_t timeout_ms);
static volatile read_fn read_timeout = (read_fn)(void *)host_runner_read_timeout;

static int failed;
static void is(const char *what, int64_t got, int64_t want) {
    printf("%s %s: %lld\n", got == want ? "ok" : "FAILED", what, (long long)got);
    if (got != want) failed = 1;
}

int main(void) {
    SOCKET door, station, runner;
    struct sockaddr_in at = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    int size = sizeof at;
    char buf[16];
    if (win_wsa_init() != 0) return 2;
    door = socket(AF_INET, SOCK_STREAM, 0);
    station = socket(AF_INET, SOCK_STREAM, 0);
    if (bind(door, (struct sockaddr *)&at, size) != 0 || getsockname(door, (struct sockaddr *)&at, &size) != 0 ||
        listen(door, 1) != 0 || connect(station, (struct sockaddr *)&at, size) != 0 ||
        (runner = accept(door, NULL, NULL)) == INVALID_SOCKET) return 2;
    is("a runner that says nothing", read_timeout((int)station, buf, sizeof buf, 0), -1);
    if (send(runner, "exit\n", 5, 0) != 5) return 2;
    is("one that says something", read_timeout((int)station, buf, sizeof buf, 10000), 5);
    closesocket(runner);
    is("one that closed", read_timeout((int)station, buf, sizeof buf, 10000), 0);
    is("no connection", read_timeout(-1, buf, sizeof buf, 0), -2);
    return failed;
}
