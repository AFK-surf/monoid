// Scheduled task entry point. The GUI subsystem avoids creating a console.
#include "win_spawn.h"
#include <shellapi.h>
static wchar_t station[32768], data[32768], path[32768];
static int follow(DWORD pid) {
    if (pid <= 1 || pid == GetCurrentProcessId())
        return 1;
    return await_exit(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
}
int WINAPI WinMain(HINSTANCE self, HINSTANCE previous, LPSTR command, int show) {
    (void)self;
    (void)previous;
    (void)command;
    (void)show;
    int n;
    wchar_t **args = CommandLineToArgvW(GetCommandLineW(), &n);
    if (!args)
        return 1;
    if (n > 2 && !wcscmp(args[1], L"--run"))
        return await_exit(launch_w(args + 2, CREATE_NO_WINDOW, NULL, NULL, NULL, NULL));
    DWORD len = GetModuleFileNameW(NULL, station, 32768);
    if (!len || len >= 32768)
        return 1;
    wchar_t *leaf = wcsrchr(station, L'\\');
    if (!leaf || wcscpy_s(leaf + 1, 32768 - (leaf + 1 - station), L"stillfail-station.exe"))
        return 1;
    args[0] = station;
    const wchar_t *root = NULL;
    for (int i = 1; i + 1 < n; i++)
        if (!wcscmp(args[i], L"--data")) {
            root = args[i + 1];
            break;
        }
    if (!root) {
        DWORD size = GetEnvironmentVariableW(L"USERPROFILE", data, 32768);
        if (!size || size >= 32768 || wcscat_s(data, 32768, L"\\.stillfail"))
            return 1;
    } else if (wcscpy_s(data, 32768, root))
        return 1;
    for (wchar_t *p = data + 1; *p; p++)
        if ((*p == L'/' || *p == L'\\') && p[-1] != L':') {
            wchar_t c = *p;
            *p = 0;
            CreateDirectoryW(data, NULL);
            *p = c;
        }
    CreateDirectoryW(data, NULL);
    if (swprintf(path, 32768, L"%ls\\stillfail.log", data) < 0)
        return 1;
    HANDLE log = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                             OPEN_ALWAYS, 0, NULL);
    if (!SetEnvironmentVariableW(L"STILLFAIL_LAUNCHER_FOLLOWED", L"1"))
        return 1;
    HANDLE child = launch_w(args, CREATE_NO_WINDOW, NULL, log, log, NULL);
    if (log != INVALID_HANDLE_VALUE)
        CloseHandle(log);
    int code = await_exit(child);
    if (swprintf(path, 32768, L"%ls\\run\\renewed-to", data) < 0)
        return 1;
    while (code == 75) {
        FILE *f = _wfopen(path, L"rb");
        unsigned long pid = 0;
        if (!f)
            break;
        int ok = fscanf(f, "%lu", &pid);
        fclose(f);
        if (ok != 1)
            break;
        code = follow(pid);
    }
    return code;
}
