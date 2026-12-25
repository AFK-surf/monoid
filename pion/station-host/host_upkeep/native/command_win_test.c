/* command.c's program lookup on Windows, under a directory named outside the system's code page (a user's own name
   in Chinese). Built and run on Windows (pipeline.yml's ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o command_win_test.exe command_win_test.c -lws2_32 && wine command_win_test.exe */
#include "command.c"
#include "spawn_detached.c"

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

static int make_file(const wchar_t *path) {
    HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    CloseHandle(h);
    return 1;
}

static char *utf8(const wchar_t *w) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    char *s = (char *)malloc((size_t)n);
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    return s;
}

/* A process started with `PATH` naming the Chinese directory, as the station inherits it: what machine_logins.pion
   reads of it (upkeep_env) and finds on it (upkeep_program_on), where the C runtime's getenv has `?`s. */
static int inherited(void) {
    int n = 0;
    char *path = upkeep_env("PATH", &n);
    const char *crt = getenv("PATH");
    printf("  (the C runtime's PATH: %s)\n", crt ? crt : "(none)");
    expect(path != NULL && n == (int)strlen(path) && strstr(path, "\xe5\xbc\xa0\xe4\xb8\x89 bin") != NULL, "an inherited PATH read whole, in UTF-8");
    expect(path != NULL && upkeep_program_on(path, "probe"), "a program found on the inherited PATH");
    expect(path != NULL && !upkeep_program_on(path, "absent"), "and no other");
    expect(upkeep_env("STILLFAIL_NOT_SET_HERE", &n) == NULL, "a variable not set: none");
    free(path);
    return failed;
}

static int run_inheriting(const wchar_t *path) {
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    wchar_t line[MAX_PATH + 16];
    swprintf(line, MAX_PATH + 16, L"\"%ls\" inherited", self);
    SetEnvironmentVariableW(L"PATH", path);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si);
    si.cb = sizeof si;
    if (!CreateProcessW(NULL, line, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) return 1;
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int)code;
}

static int query_child(int argc, const char *mode) {
    /* The C main's argv may be narrow. Check the UTF-16 argument the OS received. */
    if (argc != 3 || !wcsstr(GetCommandLineW(), L"\\\u5f20\u4e09 bin\"")) return 2;
    if (strcmp(mode, "query-empty") == 0) return 0;
    if (strcmp(mode, "query-stdout") == 0) {
        fputs("query stdout", stdout);
        return 0;
    }
    if (strcmp(mode, "query-stderr") == 0) {
        fputs("query stderr", stderr);
        return 128;
    }
    return 2;
}

static void check_queries(const char *unicode_path) {
    wchar_t self[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, self, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        expect(0, "get the query test executable's absolute path");
        return;
    }
    char *program = utf8(self);
    static const struct {
        const char *mode;
        const char *output;
        int code;
        const char *check;
    } cases[] = {
        { "query-empty", "", 0, "a query without a cancellation socket can exit 0 with empty output" },
        { "query-stdout", "query stdout", 0, "a query receives the quoted Unicode path and captures stdout" },
        { "query-stderr", "query stderr", 128, "a query captures stderr and the nonzero exit code" },
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; ++i) {
        char packed[8 * MAX_PATH];
        int len = snprintf(packed, sizeof packed, "%s%c%s%c%s", program, 0, cases[i].mode, 0, unicode_path);
        if (len < 0 || (size_t)len >= sizeof packed) {
            expect(0, "pack the test arguments");
            break;
        }
        int size = 0, code = -1;
        char *out = upkeep_git_query(packed, len + 1, 3, 5000, &size, &code);
        expect(out && code == cases[i].code && size == (int)strlen(cases[i].output) &&
               memcmp(out, cases[i].output, size) == 0, cases[i].check);
        free(out);
        if (i == 0) {
            out = upkeep_command_stdin(packed, len + 1, 3, NULL, -1, 5000, &size);
            expect(!out && size == 0, "an ordinary command still requires a cancellation socket");
            free(out);
        }
    }
    free(program);
}

static int detached_child(void) {
    char buf[512];
    DWORD got = GetEnvironmentVariableA("SD_SET", buf, (DWORD)sizeof(buf));
    fprintf(stdout, "out:set=%s\n", (got > 0 && got < sizeof(buf)) ? buf : "<missing>");
    got = GetEnvironmentVariableA("SD_DROP", buf, (DWORD)sizeof(buf));
    fprintf(stdout, "out:drop=%s\n", (got == 0 && GetLastError() == ERROR_ENVVAR_NOT_FOUND) ? "<unset>" : buf);
    got = GetEnvironmentVariableA("SD_LEAK_HANDLE", buf, (DWORD)sizeof(buf));
    if (got > 0 && got < sizeof(buf)) {
        HANDLE leaked = (HANDLE)(uintptr_t)_strtoui64(buf, NULL, 10);
        DWORD ft = GetFileType(leaked);
        DWORD err = (ft == FILE_TYPE_UNKNOWN) ? GetLastError() : 0;
        fprintf(stderr, "err:leak=%s\n", (ft == FILE_TYPE_UNKNOWN && err == ERROR_INVALID_HANDLE) ? "closed" : "open");
    } else {
        fprintf(stderr, "err:leak=missing\n");
    }
    fflush(stdout);
    fflush(stderr);
    return 0;
}

static void check_spawn_detached(const wchar_t *dir) {
    wchar_t self[MAX_PATH], log_w[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, self, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        expect(0, "get executable path for detached spawn test");
        return;
    }
    swprintf(log_w, MAX_PATH, L"%ls\\detached.log", dir);
    {
        HANDLE pre = CreateFileW(log_w, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        expect(pre != INVALID_HANDLE_VALUE, "seed stale existing detached.log");
        if (pre != INVALID_HANDLE_VALUE) {
            static const char stale[] = "stale-old-log\n";
            DWORD written = 0;
            WriteFile(pre, stale, (DWORD)(sizeof(stale) - 1), &written, NULL);
            CloseHandle(pre);
        }
    }
    SetEnvironmentVariableW(L"SD_DROP", L"must-be-removed");
    SetEnvironmentVariableW(L"sd_set", L"old-lower");

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = (DWORD)sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE hr = NULL, hw = NULL;
    expect(CreatePipe(&hr, &hw, &sa, 0), "create inheritable probe pipe");

    char *program = utf8(self);
    char *log_path = utf8(log_w);
    char argv_nul[] = "detached-child\0";
    char env_set_nul[128];
    int elen = snprintf(env_set_nul, sizeof(env_set_nul), "SD_SET=new-value%cSD_LEAK_HANDLE=%llu%c", 0, (unsigned long long)(uintptr_t)hw, 0);
    env_set_nul[elen] = '\0';
    char env_unset_nul[] = "sd_drop\0";

    int rc = upkeep_spawn_detached_to_log(program, argv_nul, 1, env_set_nul, env_unset_nul, log_path);
    expect(rc == 0, "upkeep_spawn_detached_to_log succeeds on Windows");
    CloseHandle(hr);
    CloseHandle(hw);

    char content[2048];
    memset(content, 0, sizeof(content));
    for (int i = 0; i < 100; ++i) {
        HANDLE f = CreateFileW(log_w, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
        if (f != INVALID_HANDLE_VALUE) {
            DWORD got = 0;
            if (ReadFile(f, content, (DWORD)sizeof(content) - 1, &got, NULL)) content[got] = '\0';
            CloseHandle(f);
            if (strstr(content, "out:set=") && strstr(content, "err:leak=")) break;
        }
        Sleep(50);
    }
    expect(strstr(content, "stale-old-log") == NULL, "detached spawn truncates existing log file before appending");
    expect(strstr(content, "out:set=new-value") != NULL, "detached child receives case-insensitive env_set override");
    expect(strstr(content, "out:drop=<unset>") != NULL, "detached child drops case-insensitive env_unset");
    expect(strstr(content, "err:leak=closed") != NULL, "detached child captures stderr and does not inherit unrelated handles");
    DeleteFileW(log_w);
    free(program);
    free(log_path);
}

static int env_block_has(const wchar_t *env, const wchar_t *needle) {
    for (const wchar_t *e = env; e && *e; e += wcslen(e) + 1) {
        if (wcscmp(e, needle) == 0) return 1;
    }
    return 0;
}

static int env_block_has_name(const wchar_t *env, const wchar_t *name) {
    for (const wchar_t *e = env; e && *e; e += wcslen(e) + 1) {
        if (cmd_entry_named(e, name)) return 1;
    }
    return 0;
}

static void check_cmd_shim_quoting(const wchar_t *shim) {
    char *argv[] = {
        "env",
        "probe2",
        "C:\\Users\\John Doe\\a b",
        "--format=json",
        "",
        "C:\\Users\\John Doe\\",
        "C:\\dir\\\\",
        "a&b",
        NULL,
    };
    cmd_launch_t s = { 0 };
    int ok = cmd_launch_env(argv, 8, &s);
    wchar_t want[MAX_PATH * 4];
    want[0] = 0;
    int wn = swprintf(
        want,
        sizeof want / sizeof want[0],
        L"cmd.exe /d /s /c \"\"%ls\" \"C:\\Users\\John Doe\\a b\" \"--format=json\" \"\" \"C:\\Users\\John Doe\\\\\" \"C:\\dir\\\\\\\\\" \"a&b\"\"",
        shim);
    expect(ok && wn > 0 && s.app && s.line && wcscmp(s.line, want) == 0,
           "a .cmd shim quotes spaced, equals, empty, ampersand, and trailing-backslash arguments");
    cmd_launch_free(&s);

    {
        char *barev[] = { "env", "probe2", NULL };
        cmd_launch_t b0 = { 0 };
        int bok = cmd_launch_env(barev, 2, &b0);
        wchar_t want0[MAX_PATH * 2];
        want0[0] = 0;
        int w0 = swprintf(want0, sizeof want0 / sizeof want0[0], L"cmd.exe /d /s /c \"\"%ls\"\"", shim);
        expect(bok && w0 > 0 && b0.line && wcscmp(b0.line, want0) == 0, "a .cmd shim with no extra arguments stays balanced");
        cmd_launch_free(&b0);
    }

    static const char *const bad_args[] = { "bad\"quote", "%COMSPEC%", "line1\nline2", "line1\rline2" };
    for (size_t i = 0; i < sizeof bad_args / sizeof bad_args[0]; ++i) {
        char *badv[] = { "env", "probe2", (char *)bad_args[i], NULL };
        cmd_launch_t b = { 0 };
        expect(!cmd_launch_env(badv, 3, &b), "a .cmd shim rejects arguments with quotes, %, CR, or LF");
        cmd_launch_free(&b);
    }
}

static void check_cmd_many_env_vars(const char *bin8, const wchar_t *exe) {
    SetEnvironmentVariableW(L"U0", L"drop0");
    SetEnvironmentVariableW(L"U34", L"drop34");

    char unset_names[35][16];
    char set_pairs[40][32];
    char path_set[4 * MAX_PATH];
    snprintf(path_set, sizeof path_set, "PATH=C:\\nowhere;%s", bin8);

    char *argv[1 + 35 * 2 + 40 + 1 + 2 + 1];
    int n = 0;
    argv[n++] = "env";
    for (int u = 0; u < 35; ++u) {
        snprintf(unset_names[u], sizeof unset_names[u], "U%d", u);
        argv[n++] = "-u";
        argv[n++] = unset_names[u];
    }
    for (int s = 0; s < 40; ++s) {
        snprintf(set_pairs[s], sizeof set_pairs[s], "K%d=v%d", s, s);
        argv[n++] = set_pairs[s];
    }
    argv[n++] = path_set;
    argv[n++] = "probe";
    argv[n++] = "--ok";
    argv[n] = NULL;

    cmd_launch_t l = { 0 };
    int ok = cmd_launch_env(argv, n, &l);
    expect(ok && l.app && wcscmp(l.app, exe) == 0, "cmd_launch_env resolves probe.exe past 35 unset and 41 set vars");
    expect(ok && l.line && wcsstr(l.line, L"--ok") != NULL, "cmd_launch_env preserves program arguments past >32 env entries");
    expect(ok && l.env && env_block_has(l.env, L"K0=v0") && env_block_has(l.env, L"K39=v39"),
           "cmd_launch_env keeps K0=v0 and K39=v39 in the environment block");
    expect(ok && l.env && !env_block_has_name(l.env, L"U0") && !env_block_has_name(l.env, L"U34"),
           "cmd_launch_env drops both U0 and U34 past the old 32-entry limit");
    cmd_launch_free(&l);

    SetEnvironmentVariableW(L"U0", NULL);
    SetEnvironmentVariableW(L"U34", NULL);
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "inherited") == 0) return inherited();
    if (argc > 1 && strcmp(argv[1], "detached-child") == 0) return detached_child();
    if (argc > 1 && strncmp(argv[1], "query-", 6) == 0) return query_child(argc, argv[1]);
    wchar_t tmp[MAX_PATH], dir[MAX_PATH], bin[MAX_PATH], exe[MAX_PATH], shim_dir[MAX_PATH], shim[MAX_PATH];
    GetTempPathW(MAX_PATH, tmp);
    swprintf(dir, MAX_PATH, L"%ls\u7ad9\u70b9-%lu", tmp, (unsigned long)GetCurrentProcessId());
    swprintf(bin, MAX_PATH, L"%ls\\\u5f20\u4e09 bin", dir);
    swprintf(exe, MAX_PATH, L"%ls\\probe.exe", bin);
    swprintf(shim_dir, MAX_PATH, L"%ls\\\u674e\u56db", dir);
    swprintf(shim, MAX_PATH, L"%ls\\probe2.cmd", shim_dir);
    CreateDirectoryW(dir, NULL);
    CreateDirectoryW(bin, NULL);
    CreateDirectoryW(shim_dir, NULL);
    expect(make_file(exe) && make_file(shim), "made the programs under a Chinese directory");
    char *bin8 = utf8(bin), *shim8 = utf8(shim_dir);

    /* The PATH given (as machine_logins.pion gives it): UTF-8. */
    {
        char path_set[4 * MAX_PATH];
        snprintf(path_set, sizeof path_set, "PATH=C:\\nowhere;%s", bin8);
        char *argv[] = { "env", path_set, "probe", "--version", NULL };
        cmd_launch_t l = { 0 };
        int ok = cmd_launch_env(argv, 4, &l);
        expect(ok && l.app && wcscmp(l.app, exe) == 0, "an .exe on the PATH given");
        cmd_launch_free(&l);
    }
    /* This process's own PATH. */
    {
        wchar_t own[2 * MAX_PATH];
        swprintf(own, 2 * MAX_PATH, L"C:\\nowhere;%ls;%ls", bin, shim_dir);
        SetEnvironmentVariableW(L"PATH", own);
        char *argv[] = { "env", "probe", NULL };
        cmd_launch_t l = { 0 };
        int ok = cmd_launch_env(argv, 2, &l);
        expect(ok && l.app && wcscmp(l.app, exe) == 0, "an .exe on this process's PATH");
        cmd_launch_free(&l);
        char *argv2[] = { "env", "probe2", "login", NULL };
        cmd_launch_t s = { 0 };
        ok = cmd_launch_env(argv2, 3, &s);
        expect(ok && s.line && wcsstr(s.line, shim) != NULL, "an npm shim on this process's PATH, run by cmd.exe");
        cmd_launch_free(&s);
        char *argv3[] = { "env", "absent", NULL };
        cmd_launch_t a = { 0 };
        expect(!cmd_launch_env(argv3, 2, &a), "a program on no directory of the PATH is not found");
        cmd_launch_free(&a);
        check_cmd_shim_quoting(shim);
    }
    check_cmd_many_env_vars(bin8, exe);
    {
        wchar_t own[2 * MAX_PATH];
        swprintf(own, 2 * MAX_PATH, L"C:\\nowhere;%ls", bin);
        expect(run_inheriting(own) == 0, "a process inheriting that PATH reads and finds as the station does");
    }
    check_queries(bin8);
    check_spawn_detached(dir);
    DeleteFileW(exe);
    DeleteFileW(shim);
    RemoveDirectoryW(bin);
    RemoveDirectoryW(shim_dir);
    RemoveDirectoryW(dir);
    free(bin8);
    free(shim8);
    return failed;
}
