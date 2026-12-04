/* host_tree_* on Windows: an agent gone while a process it started holds its stdin, the turn's write to it blocked on a
   full pipe; ending the child's tree from another thread unblocks it. Built and run on Windows (pipeline.yml's
   ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o tree_win_test.exe tree_win_test.c -lws2_32 -ladvapi32 && wine tree_win_test.exe */
#include "sock_fin.c"
#include <stdio.h>
#include <stdlib.h>

static HANDLE pipe_in;
static volatile LONG written_out;

static DWORD WINAPI writer(LPVOID arg) {
    (void)arg;
    static char chunk[65536];
    DWORD put = 0;
    for (int i = 0; i < 16; ++i) if (!WriteFile(pipe_in, chunk, sizeof chunk, &put, NULL)) break;
    InterlockedExchange(&written_out, 1);
    return 0;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    SECURITY_ATTRIBUTES sa = { sizeof sa, NULL, TRUE };
    HANDLE rd = NULL;
    if (!CreatePipe(&rd, &pipe_in, &sa, 4096) || !SetHandleInformation(pipe_in, HANDLE_FLAG_INHERIT, 0)) return 2;
    /* As std/proc starts a child: suspended, in a Job Object of its own that ends it with its handle. */
    HANDLE theirs = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info;
    memset(&info, 0, sizeof info);
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(theirs, JobObjectExtendedLimitInformation, &info, sizeof info);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si);
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = rd;
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    wchar_t line[] = L"cmd.exe /d /c start \"\" /b ping -n 60 127.0.0.1 >NUL";
    if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return 2;
    if (!AssignProcessToJobObject(theirs, pi.hProcess)) return 2;
    int64_t tree = host_tree_open((int)pi.dwProcessId);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    CloseHandle(rd);
    int failed = 0;
    printf("%s the tree opened\n", tree ? "ok" : "FAIL");
    failed |= !tree;
    printf("%s the agent exited, what it started holding its stdin\n", WaitForSingleObject(pi.hProcess, 10000) == WAIT_OBJECT_0 ? "ok" : "FAIL");
    HANDLE t = CreateThread(NULL, 0, writer, NULL, 0, NULL);
    int blocked = WaitForSingleObject(t, 500) == WAIT_TIMEOUT && !written_out;
    printf("%s a write to it blocked\n", blocked ? "ok" : "FAIL");
    failed |= !blocked;
    failed |= host_tree_kill(tree, (int)pi.dwProcessId) != 0;
    int freed = WaitForSingleObject(t, 5000) == WAIT_OBJECT_0;
    printf("%s ended from another thread: the write let go\n", freed ? "ok" : "FAIL");
    failed |= !freed;
    host_tree_close(tree);
    CloseHandle(t);
    CloseHandle(pi.hProcess);
    CloseHandle(pipe_in);
    CloseHandle(theirs);
    return failed;
}
