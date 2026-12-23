// UTF-16 process creation shared by the task wrapper and the launcher.
// Only pass the chosen standard handles. A renew transfers handles separately.
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <windows.h>

static wchar_t *command_line(wchar_t **argv) {
    wchar_t *line = calloc(32768, sizeof *line);
    if (!line)
        return NULL;
    size_t n = 0;
#define APPEND(c)                                                                                                      \
    do {                                                                                                               \
        if (n >= 32766) {                                                                                              \
            free(line);                                                                                                \
            return NULL;                                                                                               \
        }                                                                                                              \
        line[n++] = (c);                                                                                               \
    } while (0)
    for (; *argv; argv++) {
        if (n)
            APPEND(L' ');
        APPEND(L'"');
        const wchar_t *p = *argv;
        while (*p) {
            size_t slashes = 0;
            while (*p == L'\\') {
                slashes++;
                p++;
            }
            if (!*p || *p == L'"')
                slashes *= 2;
            if (*p == L'"')
                slashes++;
            while (slashes) {
                APPEND(L'\\');
                slashes--;
            }
            if (*p)
                APPEND(*p++);
        }
        APPEND(L'"');
    }
#undef APPEND
    return line;
}
static HANDLE launch_w(wchar_t **argv, DWORD flags, HANDLE in, HANDLE out, HANDLE err, DWORD *pid) {
    wchar_t *cmd = command_line(argv);
    if (!cmd)
        return NULL;
    STARTUPINFOEXW si = {0};
    PROCESS_INFORMATION pi = {0};
    HANDLE handles[3] = {0}, self = GetCurrentProcess();
    HANDLE originals[] = {in, out, err};
    SIZE_T n = 0;
    BOOL ready = FALSE;
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    for (int i = 0; i < 3; i++) {
        if (!originals[i] || originals[i] == INVALID_HANDLE_VALUE) {
            SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
            handles[i] = CreateFileW(L"NUL", i ? GENERIC_WRITE : GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                                     OPEN_EXISTING, 0, NULL);
            if (handles[i] == INVALID_HANDLE_VALUE)
                goto done;
        } else if (!DuplicateHandle(self, originals[i], self, &handles[i], 0, TRUE, DUPLICATE_SAME_ACCESS))
            goto done;
    }
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    InitializeProcThreadAttributeList(NULL, 1, 0, &n);
    si.lpAttributeList = malloc(n);
    if (!si.lpAttributeList || !InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &n))
        goto done;
    ready = TRUE;
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof handles,
                                   NULL, NULL))
        goto done;
    if (CreateProcessW(NULL, cmd, NULL, NULL, TRUE, flags | EXTENDED_STARTUPINFO_PRESENT, NULL, NULL, &si.StartupInfo,
                       &pi)) {
        CloseHandle(pi.hThread);
        if (pid)
            *pid = pi.dwProcessId;
    }
done:
    if (ready)
        DeleteProcThreadAttributeList(si.lpAttributeList);
    free(si.lpAttributeList);
    for (int i = 0; i < 3; i++)
        if (handles[i] && handles[i] != INVALID_HANDLE_VALUE)
            CloseHandle(handles[i]);
    free(cmd);
    return pi.hProcess;
}
static int await_exit(HANDLE p) {
    DWORD code = 1;
    if (p) {
        if (WaitForSingleObject(p, INFINITE) == WAIT_OBJECT_0)
            GetExitCodeProcess(p, &code);
        CloseHandle(p);
    }
    return (int)code;
}
