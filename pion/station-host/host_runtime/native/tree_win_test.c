/* host_tree_* on Windows, a child started as the host starts one (std/proc's pion_proc_spawn: its Job Object made and
   the child put in it before it runs): an agent gone at once, a process it started holding its stdin, the turn's write
   to it blocked on the full pipe; ending the tree from another thread unblocks it. Built with std/proc's proc_win.c of
   pion.lock's revision (its directory given by -I), and run on Windows (pipeline.yml's ui-windows) or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -I<pion>/std/proc/csrc -o tree_win_test.exe tree_win_test.c -lws2_32 -ladvapi32 */
#include "sock_fin.c"
#include "proc_win.c"

static void *child;
static volatile LONG let_go;

static DWORD WINAPI writer(LPVOID arg) {
    (void)arg;
    static uint8_t chunk[65536];
    char error[128];
    for (int i = 0; i < 256; ++i) if (pion_proc_write(child, chunk, (int32_t)sizeof chunk, error, (int32_t)sizeof error) < 0) break;
    InterlockedExchange(&let_go, 1);
    return 0;
}

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    const char *argv[] = { "cmd.exe", "/d", "/c", "start \"\" /b ping -n 60 127.0.0.1 >NUL" };
    char error[256] = "";
    child = pion_proc_spawn(argv, 4, NULL, NULL, NULL, 0, NULL, 0, 0, error, (int32_t)sizeof error);
    expect(child != NULL, "started as std/proc starts a child");
    if (!child) { printf("  %s\n", error); return 1; }
    int pid = pion_proc_pid(child);
    /* (as the host takes it: after the spawn returned, the child perhaps already gone) */
    int64_t tree = host_tree_open(child, pid);
    HANDLE leader = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
    expect(leader != NULL && WaitForSingleObject(leader, 10000) == WAIT_OBJECT_0, "the agent exited, what it started holding its stdin");
    if (leader) CloseHandle(leader);
    HANDLE t = CreateThread(NULL, 0, writer, NULL, 0, NULL);
    expect(WaitForSingleObject(t, 500) == WAIT_TIMEOUT && !let_go, "a write to it blocked");
    expect(host_tree_kill(tree, pid) == 0, "its tree ended from another thread");
    expect(WaitForSingleObject(t, 5000) == WAIT_OBJECT_0, "the write let go");
    host_tree_close(tree);
    CloseHandle(t);
    pion_proc_close(child);
    /* (a handle closed since is none: a slot taken by generation) */
    expect(host_tree_kill(tree, pid) == 0, "a closed child's tree: nothing to end");
    return failed;
}
