// The event loop owns every OVERLAPPED until completion, including cancellation.
// Each command client gets a fresh byte stream. No client may connect remotely.
#include "win.h"
#include <aclapi.h>

static HANDLE stop_event;
static BOOL WINAPI console(DWORD event) {
    (void)event;
    SetEvent(stop_event);
    return TRUE;
}

static HANDLE local_pipe(const wchar_t *name) {
    HANDLE token = NULL, h = INVALID_HANDLE_VALUE;
    DWORD n = 0;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
        return h;
    GetTokenInformation(token, TokenUser, NULL, 0, &n);
    TOKEN_USER *owner = malloc(n);
    PACL acl = NULL;
    SECURITY_DESCRIPTOR sd;
    if (!owner || !GetTokenInformation(token, TokenUser, owner, n, &n))
        goto done;
    DWORD size = sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) + GetLengthSid(owner->User.Sid);
    acl = malloc(size);
    if (!acl || !InitializeAcl(acl, size, ACL_REVISION) ||
        !AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, owner->User.Sid) ||
        !InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorDacl(&sd, TRUE, acl, FALSE))
        goto done;
    SECURITY_ATTRIBUTES sa = {sizeof sa, &sd, FALSE};
    h = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                         PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536,
                         0, &sa);
done:
    free(acl);
    free(owner);
    CloseHandle(token);
    return h;
}
static DWORD remaining(ULONGLONG end) {
    ULONGLONG t = GetTickCount64();
    return end > t ? (DWORD)(end - t) : 0;
}
// A deadline covers the whole frame, not each individual fragment.
static int transfer(HANDLE h, void *buf, DWORD size, int write_op, ULONGLONG end) {
    OVERLAPPED o = {0};
    o.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!o.hEvent)
        return -1;
    DWORD n = 0;
    BOOL ok = !buf       ? ConnectNamedPipe(h, &o)
              : write_op ? WriteFile(h, buf, size, &n, &o)
                         : ReadFile(h, buf, size, &n, &o);
    if (!ok) {
        DWORD err = GetLastError();
        if (!buf && err == ERROR_PIPE_CONNECTED)
            ok = TRUE;
        else if (err == ERROR_IO_PENDING) {
            DWORD wait = WaitForSingleObject(o.hEvent, remaining(end));
            if (wait != WAIT_OBJECT_0)
                CancelIoEx(h, &o);
            ok = GetOverlappedResult(h, &o, &n, TRUE);
        }
    }
    CloseHandle(o.hEvent);
    return ok ? (int)n : -1;
}
static int send_all(HANDLE h, const char *s, int n, ULONGLONG end) {
    int off = 0;
    while (off < n) {
        if (!remaining(end))
            break;
        int k = transfer(h, (void *)(s + off), n - off, 1, end);
        if (k <= 0)
            break;
        off += k;
    }
    return off;
}

typedef struct {
    HANDLE pipe, process;
    DWORD pid;
    OVERLAPPED io;
    enum { Idle, Connecting, Reading, Closed } phase;
    char buf[16384];
} Channel;
static Channel nodes[MAX_NODES], asks;
static int peer;
static int serial;
static char next_name[128];

static int listen_pipe(Channel *ch) {
    HANDLE event = ch->io.hEvent;
    ResetEvent(event);
    memset(&ch->io, 0, sizeof ch->io);
    ch->io.hEvent = event;
    ch->phase = Idle;
    if (ConnectNamedPipe(ch->pipe, &ch->io))
        return 0;
    DWORD error = GetLastError();
    if (error == ERROR_IO_PENDING)
        ch->phase = Connecting;
    else if (error != ERROR_PIPE_CONNECTED && error != ERROR_NO_DATA)
        return -1;
    /* Without FlushFileBuffers on the client side, a client that writes its
       command and closes immediately can leave ConnectNamedPipe returning
       ERROR_NO_DATA (232) while buffered bytes remain readable. Keep
       ch->phase == Idle so arm() reads them and closes on ERROR_BROKEN_PIPE. */
    return 0;
}
static int attach(Channel *ch, HANDLE h, int connected) {
    if (h == INVALID_HANDLE_VALUE)
        return -1;
    ch->pipe = h;
    ch->phase = Idle;
    ch->io.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (ch->io.hEvent && (connected || !listen_pipe(ch)))
        return 0;
    if (ch->io.hEvent)
        CloseHandle(ch->io.hEvent);
    CloseHandle(h);
    ch->pipe = NULL;
    return -1;
}
static void dispose(Channel *ch) {
    if (!ch->pipe)
        return;
    if (ch->phase == Connecting || ch->phase == Reading) {
        DWORD count;
        CancelIoEx(ch->pipe, &ch->io);
        GetOverlappedResult(ch->pipe, &ch->io, &count, TRUE);
    }
    CloseHandle(ch->io.hEvent);
    CloseHandle(ch->pipe);
    ch->pipe = NULL;
    ch->phase = Closed;
}
static Channel *channel(int fd) {
    if (fd == 3)
        return &asks;
    return fd >= CONTROL && fd < CONTROL + MAX_NODES ? &nodes[fd - CONTROL] : NULL;
}
static Channel *find_node(int id) {
    for (int i = 0; i < MAX_NODES; i++)
        if (nodes[i].process && nodes[i].pid == (DWORD)id)
            return &nodes[i];
    return NULL;
}
static int open_commands(void) {
    wchar_t name[128];
    swprintf(name, 128, L"\\\\.\\pipe\\stillfail-launcher-%lu", GetCurrentProcessId());
    return attach(&asks, local_pipe(name), 0);
}
int pipe_init(void) {
    stop_event = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!stop_event || open_commands())
        return -1;
    SetConsoleCtrlHandler(console, TRUE);
    SetProcessShutdownParameters(0x300, 0);
    return 0;
}
const char *sf_next_name(void) {
    snprintf(next_name, sizeof next_name, "\\\\.\\pipe\\stillfail-launcher-%lu-%d", GetCurrentProcessId(), ++serial);
    return next_name;
}
int sf_spawn(char **argv, int mcp, int admin, const char *front) {
    (void)mcp;
    (void)admin;
    (void)front;
    for (int i = 0; i < MAX_NODES; i++) {
        Channel *ch = &nodes[i];
        if (ch->pipe || ch->process)
            continue;
        wchar_t *name = wide(next_name);
        if (!name)
            return -1;
        HANDLE h = local_pipe(name);
        free(name);
        if (attach(ch, h, 0))
            return -1;
        ch->process = spawn(argv, CREATE_NEW_PROCESS_GROUP, GetStdHandle(STD_OUTPUT_HANDLE),
                            GetStdHandle(STD_ERROR_HANDLE), &ch->pid);
        if (!ch->process) {
            dispose(ch);
            return -1;
        }
        peer = CONTROL + i;
        return (int)ch->pid;
    }
    return -1;
}
int sf_peer(void) { return peer; }
int sf_wait(int id) {
    Channel *ch = find_node(id);
    if (!ch)
        return 0;
    if (WaitForSingleObject(ch->process, 0) != WAIT_OBJECT_0)
        return -1;
    DWORD code = 1;
    GetExitCodeProcess(ch->process, &code);
    CloseHandle(ch->process);
    ch->process = NULL;
    if (code == 0x40010004 || code == 0xc000026b)
        return 512;
    return code > 255 ? 1 : (int)code;
}
int sf_kill(int id, int group) {
    (void)group;
    Channel *ch = id > 1 ? find_node(id) : NULL;
    return ch && TerminateProcess(ch->process, 1) ? 0 : -1;
}
int sf_close(int fd) {
    Channel *ch = channel(fd);
    if (!ch)
        return -1;
    dispose(ch);
    return 0;
}
static void arm(Channel *ch) {
    if (!ch->pipe || ch->phase != Idle)
        return;
    HANDLE evt = ch->io.hEvent;
    memset(&ch->io, 0, sizeof ch->io);
    ch->io.hEvent = evt;
    ResetEvent(evt);
    DWORD n;
    if (!ReadFile(ch->pipe, ch->buf, sizeof ch->buf, &n, &ch->io) && GetLastError() != ERROR_IO_PENDING) {
        ch->phase = Closed;
        return;
    }
    ch->phase = Reading;
}
int sf_read(int fd, char *out, int capacity) {
    Channel *ch = channel(fd);
    if (!ch || !ch->pipe || capacity < (int)sizeof ch->buf)
        return 0;
    for (;;) {
        arm(ch);
        if (ch->phase == Closed)
            break;
        DWORD n = 0;
        if (!GetOverlappedResult(ch->pipe, &ch->io, &n, FALSE)) {
            if (GetLastError() == ERROR_IO_INCOMPLETE)
                return -1;
            break;
        }
        int connected = ch->phase == Connecting;
        ch->phase = Idle;
        if (connected)
            continue;
        if (!n)
            break;
        memcpy(out, ch->buf, n);
        return (int)n;
    }
    ch->phase = Closed;
    if (ch == &asks) {
        DisconnectNamedPipe(ch->pipe);
        if (listen_pipe(ch))
            SetEvent(stop_event);
    }
    return 0;
}
int sf_send(int fd, const char *data, int n) {
    Channel *ch = channel(fd);
    if (!ch || !ch->pipe || ch->phase == Closed)
        return n;
    if (ch->phase == Connecting)
        return 0;
    int sent = send_all(ch->pipe, data, n, GetTickCount64() + RENEW_MS);
    if (sent != n) {
        dispose(ch);
        return n;
    }
    return sent;
}
void sf_watch(int fd, int writing) {
    (void)writing;
    Channel *ch = channel(fd);
    if (ch)
        arm(ch);
}
int sf_stopped(void) { return WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0; }
int sf_poll(int ms) {
    HANDLE events[2 + 2 * MAX_NODES];
    DWORD n = 0;
    events[n++] = stop_event;
    for (int i = -1; i < MAX_NODES; i++) {
        Channel *ch = i < 0 ? &asks : &nodes[i];
        if (ch->process)
            events[n++] = ch->process;
        if (ch->pipe) {
            arm(ch);
            if (ch->phase == Closed)
                return 0;
            events[n++] = ch->io.hEvent;
        }
    }
    DWORD result = WaitForMultipleObjects(n, events, FALSE, ms);
    if (result == WAIT_OBJECT_0)
        SetEvent(stop_event);
    return result == WAIT_FAILED ? -1 : 0;
}

// Finish or cancel the one outstanding read before duplicating its handle.
// Return any bytes won by the completion so Pion can frame and transfer them.
int sf_pause(int fd, char *dst) {
    Channel *ch = channel(fd);
    if (!ch || !ch->pipe || ch->phase == Connecting || ch->phase == Closed)
        return -1;
    if (ch->phase == Idle)
        return 0;
    CancelIoEx(ch->pipe, &ch->io);
    DWORD n = 0;
    ch->phase = Idle;
    if (!GetOverlappedResult(ch->pipe, &ch->io, &n, TRUE))
        return GetLastError() == ERROR_OPERATION_ABORTED ? 0 : -1;
    memcpy(dst, ch->buf, n);
    return (int)n;
}

static HANDLE renewal = INVALID_HANDLE_VALUE;
HANDLE successor;
static DWORD successor_pid;

int sf_begin_transfer(char **args, const char *name) {
    wchar_t *w = wide(name);
    if (!w)
        return -1;
    renewal = local_pipe(w);
    free(w);
    if (renewal == INVALID_HANDLE_VALUE)
        return -1;
    successor =
        spawn(args, CREATE_NO_WINDOW, GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE), &successor_pid);
    if (!successor || transfer(renewal, NULL, 0, 0, GetTickCount64() + RENEW_MS) < 0)
        return -1;
    ULONG client = 0;
    if (!GetNamedPipeClientProcessId(renewal, &client) || client != successor_pid)
        return -1;
    return (int)successor_pid;
}
int64_t sf_give_control(int fd) {
    Channel *ch = channel(fd);
    HANDLE theirs;
    if (!ch || !ch->pipe || !successor ||
        !DuplicateHandle(GetCurrentProcess(), ch->pipe, successor, &theirs, 0, FALSE, DUPLICATE_SAME_ACCESS))
        return -1;
    return (int64_t)(uintptr_t)theirs;
}
int sf_open_transfer(const char *name) {
    wchar_t *w = wide(name);
    if (!w)
        return -1;
    renewal = CreateFileW(w, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                          FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
    free(w);
    ULONG server = 0;
    if (renewal == INVALID_HANDLE_VALUE || !GetNamedPipeServerProcessId(renewal, &server))
        return -1;
    return (int)server;
}
int sf_take_control(int pid, int64_t value) {
    if (pid <= 1 || value <= 0)
        return -1;
    HANDLE h = (HANDLE)(uintptr_t)value;
    ULONG client = 0;
    if (GetFileType(h) != FILE_TYPE_PIPE || !GetNamedPipeClientProcessId(h, &client) || client != (DWORD)pid)
        return -1;
    Channel *ch = &nodes[0];
    if (attach(ch, h, 1))
        return -1;
    ch->pid = pid;
    ch->process = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
    if (!ch->process) {
        dispose(ch);
        return -1;
    }
    return CONTROL;
}
int sf_frame_send(const char *data, int size) {
    return send_all(renewal, data, size, GetTickCount64() + RENEW_MS) == size;
}
char *sf_frame_read(void) {
    static char *line;
    size_t size = 0;
    ULONGLONG end = GetTickCount64() + RENEW_MS;
    free(line);
    line = NULL;
    while (remaining(end)) {
        char *more = realloc(line, size + 16385);
        if (!more)
            return "";
        line = more;
        int n = transfer(renewal, line + size, 16384, 0, end);
        if (n <= 0)
            return "";
        size += n;
        // Every next frame is gated by our reply.
        if (line[size - 1] == '\n') {
            line[size] = 0;
            return line;
        }
    }
    return "";
}
void sf_finish_transfer(int abort_child) {
    if (successor) {
        if (abort_child) {
            if (WaitForSingleObject(successor, 0) == WAIT_TIMEOUT)
                TerminateProcess(successor, 1);
            WaitForSingleObject(successor, RENEW_MS);
        }
        CloseHandle(successor);
        successor = NULL;
    }
    if (renewal != INVALID_HANDLE_VALUE) {
        CloseHandle(renewal);
        renewal = INVALID_HANDLE_VALUE;
    }
}
int sf_capture(char **args, int ms, int front, char *out, int limit) {
    (void)front;
    wchar_t name[128];
    swprintf(name, 128, L"\\\\.\\pipe\\stillfail-version-%lu", GetCurrentProcessId());
    HANDLE r = local_pipe(name);
    if (r == INVALID_HANDLE_VALUE)
        return -1;
    HANDLE w = CreateFileW(name, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    if (w == INVALID_HANDLE_VALUE) {
        CloseHandle(r);
        return -1;
    }
    ULONGLONG end = GetTickCount64() + ms;
    HANDLE p = spawn(args, CREATE_NO_WINDOW, w, NULL, NULL);
    CloseHandle(w);
    if (!p) {
        CloseHandle(r);
        return -1;
    }
    int result = -2, n = 0;
    while (remaining(end)) {
        int got = transfer(r, out + n, limit + 1 - n, 0, end);
        if (got <= 0) {
            DWORD code;
            if (WaitForSingleObject(p, remaining(end)) == WAIT_OBJECT_0)
                result = GetExitCodeProcess(p, &code) && !code ? n : -3;
            break;
        }
        n += got;
        if (n > limit) {
            result = -3;
            break;
        }
    }
    if (result < 0 && WaitForSingleObject(p, 0) == WAIT_TIMEOUT) {
        TerminateProcess(p, 1);
        WaitForSingleObject(p, 1000);
    }
    CloseHandle(p);
    CloseHandle(r);
    return result;
}
