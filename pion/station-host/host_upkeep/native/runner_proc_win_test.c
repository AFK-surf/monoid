/* Whether a pid is still a runner's on Windows, in real processes (runner_proc.c): this program, copied under a runner's
   names and under another, each waiting to be ended. Built and run on Windows (pipeline.yml's ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -Wall -Wextra -o runner_proc_win_test.exe runner_proc_win_test.c */
#include "runner_proc.c"

#include <stdio.h>

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

static void need(int ok, const char *what) {
    if (ok) return;
    printf("FAIL %s: %lu\n", what, GetLastError());
    exit(1);
}

/* This program under `name`, in a temporary directory of this run, until it is ended. */
static PROCESS_INFORMATION run_as(const WCHAR *name, WCHAR *copy) {
    WCHAR self[MAX_PATH], dir[MAX_PATH], line[MAX_PATH + 16];
    STARTUPINFOW si = {.cb = sizeof si};
    PROCESS_INFORMATION pi = {0};
    need(GetModuleFileNameW(NULL, self, MAX_PATH) > 0 && GetTempPathW(MAX_PATH, dir) > 0, "its own path");
    _snwprintf(copy, MAX_PATH, L"%lsrunner-proc-%lu", dir, GetCurrentProcessId());
    need(CreateDirectoryW(copy, NULL) || GetLastError() == ERROR_ALREADY_EXISTS, "a directory for it");
    _snwprintf(copy, MAX_PATH, L"%lsrunner-proc-%lu\\%ls", dir, GetCurrentProcessId(), name);
    need(CopyFileW(self, copy, FALSE), "a copy of it");
    _snwprintf(line, MAX_PATH + 16, L"\"%ls\" --wait", copy);
    need(CreateProcessW(copy, line, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi), "the copy started");
    return pi;
}

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "--wait")) { Sleep(60000); return 0; }
    static const struct { const WCHAR *name; int runner; } programs[] = {
        {L"stillfail-runner.exe", 1},
        {L"stillfail-runner-0a1b2c3d.exe", 1},
        {L"Stillfail-Runner.exe", 1},
        {L"other-program.exe", 0},
        {L"not-stillfail-runner.exe", 0},
    };
    for (int i = 0; i < (int)(sizeof programs / sizeof *programs); i++) {
        WCHAR copy[MAX_PATH];
        PROCESS_INFORMATION pi = run_as(programs[i].name, copy);
        int pid = (int)pi.dwProcessId, runner = programs[i].runner;
        uint64_t at = began(pi.hProcess);
        printf("-- %ls\n", programs[i].name);
        expect(hu_runner_pid_taken(pid) == !runner, "its pid is a runner's, or another's");
        expect(runner_live(pid, at) == runner, "it is the runner that began then, or none");
        expect(runner_live(pid, at - CLOCK_SLACK_MS - 1) == 0, "one that began later is no runner from before");
        /* (a handle with no right to ask the program's name by) */
        HANDLE blind = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
        need(blind != NULL, "a handle that may only wait");
        expect(!sf_other_program(blind), "a program that cannot be read is taken for the runner's");
        CloseHandle(blind);
        /* (what has a runner's pid since is not ended for it) */
        expect(hu_runner_stop(pid, (int64_t)at, 10000) == runner, "a runner is ended, and no other program");
        expect(is_live(pi.hProcess) == !runner, "another program goes on");
        TerminateProcess(pi.hProcess, 0);
        WaitForSingleObject(pi.hProcess, INFINITE);
        /* (still held here, so its pid is nobody else's yet) */
        expect(!hu_runner_pid_taken(pid), "nobody has the pid of one that is over");
        expect(runner_live(pid, at) == 0, "one that is over does not run");
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        DeleteFileW(copy);
        *wcsrchr(copy, L'\\') = 0;
        RemoveDirectoryW(copy);
    }
    return failed;
}
