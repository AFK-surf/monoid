#include "win.h"
#include "win_spawn.h"
#include <tlhelp32.h>

wchar_t *wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    wchar_t *out = n ? malloc((size_t)n * sizeof *out) : NULL;
    if (out && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, out, n)) {
        free(out);
        return NULL;
    }
    return out;
}
HANDLE spawn(char **args, DWORD flags, HANDLE output, HANDLE error, DWORD *pid) {
    size_t n = 0;
    while (args[n])
        n++;
    wchar_t **argv = calloc(n + 1, sizeof *argv);
    if (!argv)
        return NULL;
    size_t i = 0;
    while (i < n && (argv[i] = wide(args[i])))
        i++;
    HANDLE p = i == n ? launch_w(argv, flags, NULL, output, error, pid) : NULL;
    while (i)
        free(argv[--i]);
    free(argv);
    return p;
}
static volatile UINT pass_prev_cp = 0;
static BOOL WINAPI pass_ctrl(DWORD event) {
    if (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT)
        return TRUE;
    UINT prev = pass_prev_cp;
    if (prev)
        SetConsoleOutputCP(prev);
    return FALSE;
}
int sf_pass(char **args) {
    DWORD pid;
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    DWORD mode = 0;
    UINT prev_cp = 0;
    if ((out && out != INVALID_HANDLE_VALUE && GetConsoleMode(out, &mode)) ||
        (err && err != INVALID_HANDLE_VALUE && GetConsoleMode(err, &mode))) {
        UINT cp = GetConsoleOutputCP();
        if (cp != 0 && cp != CP_UTF8 && SetConsoleCtrlHandler(pass_ctrl, TRUE)) {
            if (SetConsoleOutputCP(CP_UTF8)) {
                prev_cp = cp;
                pass_prev_cp = cp;
            } else {
                SetConsoleCtrlHandler(pass_ctrl, FALSE);
            }
        }
    }
    HANDLE p = spawn(args, 0, out, err, &pid);
    if (!p) {
        if (prev_cp) {
            pass_prev_cp = 0;
            SetConsoleOutputCP(prev_cp);
            SetConsoleCtrlHandler(pass_ctrl, FALSE);
        }
        return -1;
    }
    int code = await_exit(p);
    if (prev_cp) {
        pass_prev_cp = 0;
        SetConsoleOutputCP(prev_cp);
        SetConsoleCtrlHandler(pass_ctrl, FALSE);
    }
    ExitProcess((UINT)code);
}
const char *sf_exe(void) {
    static char path[131072];
    wchar_t w[32768];
    DWORD n = GetModuleFileNameW(NULL, w, 32768);
    if (!n || n >= 32768 || !WideCharToMultiByte(CP_UTF8, 0, w, -1, path, sizeof path, NULL, NULL))
        return "";
    for (char *p = path; *p; p++)
        if (*p == '\\')
            *p = '/';
    return path;
}
int64_t sf_now(void) {
    ULONGLONG ticks;
    return QueryUnbiasedInterruptTime(&ticks) ? (int64_t)(ticks / 10000) : (int64_t)GetTickCount64();
}
// sf_now() already uses QueryUnbiasedInterruptTime, which pauses during sleep.
int64_t sf_uptime_ms(void) { return sf_now(); }
int sf_parent(void) {
    static HANDLE parent;
    static int id;
    if (!parent) {
        HANDLE all = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (all == INVALID_HANDLE_VALUE)
            return 0;
        PROCESSENTRY32W entry = {0};
        entry.dwSize = sizeof entry;
        for (BOOL more = Process32FirstW(all, &entry); more; more = Process32NextW(all, &entry)) {
            if (entry.th32ProcessID == GetCurrentProcessId()) {
                id = (int)entry.th32ParentProcessID;
                parent = OpenProcess(SYNCHRONIZE, FALSE, id);
                break;
            }
        }
        CloseHandle(all);
    }
    return parent && WaitForSingleObject(parent, 0) == WAIT_TIMEOUT ? id : 0;
}
void sf_log(const char *level, const char *msg) {
    SYSTEMTIME t;
    GetSystemTime(&t);
    fprintf(stderr, "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ %5s stillfail-station: %s\n", t.wYear, t.wMonth, t.wDay,
            t.wHour, t.wMinute, t.wSecond, t.wMilliseconds, level, msg);
    fflush(stderr);
}
int sf_remove(const char *name) {
    wchar_t *path = wide(name);
    int ok = path && DeleteFileW(path);
    free(path);
    return ok ? 0 : -1;
}
static HANDLE lock = INVALID_HANDLE_VALUE;
void sf_unlock(void) {
    if (lock == INVALID_HANDLE_VALUE)
        return;
    OVERLAPPED o = {0};
    UnlockFileEx(lock, 0, MAXDWORD, MAXDWORD, &o);
    CloseHandle(lock);
    lock = INVALID_HANDLE_VALUE;
}
int sf_lock(const char *name) {
    wchar_t *path = wide(name);
    if (!path || lock != INVALID_HANDLE_VALUE) {
        free(path);
        return -1;
    }
    HANDLE h = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_ALWAYS, 0, NULL);
    free(path);
    if (h == INVALID_HANDLE_VALUE)
        return -1;
    OVERLAPPED o = {0};
    if (!LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &o)) {
        DWORD e = GetLastError();
        CloseHandle(h);
        return e == ERROR_LOCK_VIOLATION ? -2 : -1;
    }
    lock = h;
    return 4;
}
static wchar_t *temporary(wchar_t *path) {
    if (!path)
        return NULL;
    size_t n = wcslen(path) + 32;
    wchar_t *tmp = malloc(n * sizeof *tmp);
    if (tmp)
        swprintf(tmp, n, L"%ls.tmp-%lu", path, GetCurrentProcessId());
    return tmp;
}
static int is_transient_win_lock(DWORD err) {
    return err == ERROR_ACCESS_DENIED || err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION;
}
static int wait_for_lock(DWORD err, size_t attempt) {
    static const DWORD delays[] = {20, 40, 80, 160};
    if (!is_transient_win_lock(err) || attempt >= sizeof delays / sizeof delays[0])
        return 0;
    Sleep(delays[attempt]);
    return 1;
}
static int move_replace_retrying(const wchar_t *src, const wchar_t *dst) {
    for (size_t attempt = 0; !MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING); ++attempt) {
        if (!wait_for_lock(GetLastError(), attempt))
            return 0;
    }
    return 1;
}
static int delete_if_exists_retrying(const wchar_t *path) {
    for (size_t attempt = 0; !DeleteFileW(path); ++attempt) {
        DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND)
            return 1;
        if (!wait_for_lock(err, attempt))
            return 0;
    }
    return 1;
}
int sf_put(const char *name, const char *s, int n) {
    wchar_t *path = wide(name), *tmp = temporary(path);
    int rc = -1;
    if (!tmp)
        goto done;
    DeleteFileW(tmp);
    HANDLE h = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE)
        goto done;
    while (n > 0) {
        DWORD wrote = 0;
        if (!WriteFile(h, s, n, &wrote, NULL) || !wrote)
            break;
        n -= wrote;
        s += wrote;
    }
    if (CloseHandle(h) && !n && move_replace_retrying(tmp, path))
        rc = 0;
    else
        DeleteFileW(tmp);
done:
    free(path);
    free(tmp);
    return rc;
}
const char *sf_stamp(const char *name) {
    static char stamp[128];
    WIN32_FILE_ATTRIBUTE_DATA d;
    wchar_t *path = wide(name);
    int ok = path && GetFileAttributesExW(path, GetFileExInfoStandard, &d);
    free(path);
    if (!ok || (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
        return "";
    uint64_t t = ((uint64_t)d.ftLastWriteTime.dwHighDateTime << 32) | d.ftLastWriteTime.dwLowDateTime;
    if (t < 116444736000000000ULL)
        return "";
    t -= 116444736000000000ULL;
    uint64_t size = ((uint64_t)d.nFileSizeHigh << 32) | d.nFileSizeLow;
    snprintf(stamp, sizeof stamp, "%llu:%llu.%llu", size, t / 10000000, (t % 10000000) * 100);
    return stamp;
}
int sf_save(const char *source, const char *target, const char *meta) {
    wchar_t *src = wide(source), *dst = wide(target), *tmp = temporary(dst), *old = wide(meta);
    int rc = -1;
    if (!src || !tmp || !old)
        goto done;
    DeleteFileW(tmp);
    if (!CreateHardLinkW(tmp, src, NULL) && !CopyFileW(src, tmp, TRUE))
        goto done;
    if (delete_if_exists_retrying(old) && move_replace_retrying(tmp, dst))
        rc = 0;
    else
        DeleteFileW(tmp);
done:
    free(old);
    free(tmp);
    free(dst);
    free(src);
    return rc;
}
const char *sf_image(const char *name) {
    static char hex[32];
    wchar_t *path = wide(name);
    if (!path)
        return "";
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    free(path);
    if (h == INVALID_HANDLE_VALUE)
        return "";
    unsigned char data[32768];
    DWORD n;
    uint64_t hash = 14695981039346656037ULL;
    int ok;
    while ((ok = ReadFile(h, data, sizeof data, &n, NULL)) && n) {
        for (DWORD i = 0; i < n; i++)
            hash = (hash ^ data[i]) * 1099511628211ULL;
    }
    CloseHandle(h);
    if (!ok)
        return "";
    snprintf(hex, sizeof hex, "%016llx", hash);
    return hex;
}
// Read a file with FILE_SHARE_DELETE so concurrent atomic replacements (e.g. health.json)
// are not blocked by Pion runtime's _wopen-based fs_read on Windows.
char *sf_read_file(const char *name, int *out_len) {
    if (out_len)
        *out_len = 0;
    if (!name)
        return NULL;
    wchar_t *path = wide(name);
    if (!path)
        return NULL;
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    free(path);
    if (h == INVALID_HANDLE_VALUE)
        return NULL;
    if (GetFileType(h) != FILE_TYPE_DISK) {
        CloseHandle(h);
        return NULL;
    }
    LARGE_INTEGER sz;
    const size_t max_bytes = 64u * 1024u * 1024u;
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart < 0 || (uint64_t)sz.QuadPart > max_bytes) {
        CloseHandle(h);
        return NULL;
    }
    size_t cap = sz.QuadPart > 0 ? (size_t)sz.QuadPart : 256u;
    char *buf = malloc(cap + 1u);
    if (!buf) {
        CloseHandle(h);
        return NULL;
    }
    size_t total = 0;
    for (;;) {
        if (total == cap) {
            char probe = 0;
            DWORD pgot = 0;
            if (!ReadFile(h, &probe, 1u, &pgot, NULL)) {
                free(buf);
                CloseHandle(h);
                return NULL;
            }
            if (pgot == 0)
                break;
            if (cap >= max_bytes) {
                free(buf);
                CloseHandle(h);
                return NULL;
            }
            size_t next = cap <= max_bytes / 2u ? cap * 2u : max_bytes;
            char *grown = realloc(buf, next + 1u);
            if (!grown) {
                free(buf);
                CloseHandle(h);
                return NULL;
            }
            buf = grown;
            cap = next;
            buf[total++] = probe;
            continue;
        }
        size_t rem = cap - total;
        DWORD want = rem > 0x1000000u ? 0x1000000u : (DWORD)rem;
        DWORD got = 0;
        if (!ReadFile(h, buf + total, want, &got, NULL)) {
            free(buf);
            CloseHandle(h);
            return NULL;
        }
        if (got == 0)
            break;
        total += (size_t)got;
    }
    CloseHandle(h);
    buf[total] = '\0';
    if (out_len)
        *out_len = (int)total;
    return buf;
}
void sf_free_buf(char *p) { free(p); }

SOCKET listeners[2] = {INVALID_SOCKET, INVALID_SOCKET};
int sf_init(void) {
    WSADATA d;
    return WSAStartup(MAKEWORD(2, 2), &d);
}
int sf_bind(int port) {
    int index = listeners[0] == INVALID_SOCKET ? 0 : 1;
    SOCKET s = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
    if (s == INVALID_SOCKET)
        return -1;
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a.sin_port = htons((u_short)port);
    if (bind(s, (void *)&a, sizeof a) || listen(s, SOMAXCONN)) {
        int error = WSAGetLastError();
        closesocket(s);
        return error == WSAEADDRINUSE ? -2 : -1;
    }
    listeners[index] = s;
    return index;
}
int sf_port(int id) {
    struct sockaddr_in a;
    int len = sizeof a;
    if (id < 0 || id > 1 || getsockname(listeners[id], (void *)&a, &len) || a.sin_family != AF_INET ||
        a.sin_addr.s_addr != htonl(INADDR_LOOPBACK))
        return -1;
    return ntohs(a.sin_port);
}
int sf_start_proxies(void) { return sf_open_proxy(0, listeners[0]) || sf_open_proxy(1, listeners[1]); }
#define INFO_BYTES sizeof(WSAPROTOCOL_INFOW)
int sf_info_size(void) { return INFO_BYTES; }
int sf_export_socket(int index, int pid, void *out) {
    WSAPROTOCOL_INFOW info = {0};
    if (index < 0 || index > 1 || pid <= 1 || WSADuplicateSocketW(listeners[index], pid, &info))
        return -1;
    memcpy(out, &info, INFO_BYTES);
    return 0;
}
int sf_import_socket(int index, const void *data, int len, int port) {
    WSAPROTOCOL_INFOW info;
    if (index < 0 || index > 1 || len != (int)INFO_BYTES || port <= 0 || port > 65535)
        return -1;
    memcpy(&info, data, INFO_BYTES);
    if (info.iAddressFamily != AF_INET || info.iSocketType != SOCK_STREAM || info.iProtocol != IPPROTO_TCP)
        return -1;
    SOCKET s = WSASocketW(FROM_PROTOCOL_INFO, FROM_PROTOCOL_INFO, FROM_PROTOCOL_INFO, &info, 0,
                          WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
    if (s == INVALID_SOCKET)
        return -1;
    listeners[index] = s;
    int acceptor = 0, n = sizeof acceptor;
    if (sf_port(index) != port || getsockopt(s, SOL_SOCKET, SO_ACCEPTCONN, (char *)&acceptor, &n) || !acceptor) {
        closesocket(s);
        listeners[index] = INVALID_SOCKET;
        return -1;
    }
    return 0;
}

const char *sf_platform(void) {
#if defined(__aarch64__) || defined(_M_ARM64)
    return "win32-arm64";
#else
    return "win32-x64";
#endif
}
