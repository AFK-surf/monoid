#ifdef _WIN32
// Windows: the runtime's descriptors are Winsock SOCKETs (pion_rt.c `pion_to_sock`), polled with WSAPoll and closed
// with closesocket, so every descriptor made here is one too.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <sddl.h>
#include <wchar.h>
#include <errno.h>
#include <stdint.h>
#include <string.h>

static INIT_ONCE host_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK host_wsa_start(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    WSADATA wsa;
    return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
}

// Half-closes the write side of a stream socket; a peer already gone (WSAENOTCONN) is no failure, as on Unix.
int host_shutdown_write(int fd) {
    if (fd < 0) return -1;
    if (shutdown((SOCKET)(uintptr_t)(unsigned)fd, SD_SEND) == 0) return 0;
    return WSAGetLastError() == WSAENOTCONN ? 0 : -1;
}

// Windows has no socketpair: a connected pair of loopback TCP sockets (as pion_rt.c's wakeup pair), the accepted end
// checked to be the one this process dialed (another local process connecting to the short-lived listener first is
// refused), kept from child processes, TCP_NODELAY, and non-blocking when asked. 0, or a negative errno.
int host_socketpair(int *out_a, int *out_b, int nonblock) {
    if (!InitOnceExecuteOnce(&host_wsa_once, host_wsa_start, NULL, NULL)) return -EIO;
    SOCKET l = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
    if (l == INVALID_SOCKET) return -EMFILE;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int alen = (int)sizeof addr;
    int yes = 1;
    (void)setsockopt(l, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&yes, (int)sizeof yes);
    if (bind(l, (struct sockaddr *)&addr, alen) != 0 || listen(l, 1) != 0 ||
        getsockname(l, (struct sockaddr *)&addr, &alen) != 0) {
        closesocket(l);
        return -EIO;
    }
    SOCKET a = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
    if (a == INVALID_SOCKET || connect(a, (struct sockaddr *)&addr, alen) != 0) {
        if (a != INVALID_SOCKET) closesocket(a);
        closesocket(l);
        return -ECONNREFUSED;
    }
    SOCKET b = accept(l, NULL, NULL);
    closesocket(l);
    struct sockaddr_in mine, theirs;
    int mlen = (int)sizeof mine, tlen = (int)sizeof theirs;
    if (b == INVALID_SOCKET || (uint64_t)a > 0x7FFFFFFFULL || (uint64_t)b > 0x7FFFFFFFULL ||
        getsockname(a, (struct sockaddr *)&mine, &mlen) != 0 || getpeername(b, (struct sockaddr *)&theirs, &tlen) != 0 ||
        mine.sin_family != AF_INET || theirs.sin_family != AF_INET || mine.sin_addr.s_addr != theirs.sin_addr.s_addr ||
        mine.sin_port != theirs.sin_port) {
        if (b != INVALID_SOCKET) closesocket(b);
        closesocket(a);
        return -ECONNREFUSED;
    }
    SOCKET both[2] = { a, b };
    for (int i = 0; i < 2; ++i) {
        u_long mode = nonblock ? 1UL : 0UL;
        (void)setsockopt(both[i], IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, (int)sizeof yes);
        if (!SetHandleInformation((HANDLE)both[i], HANDLE_FLAG_INHERIT, 0) ||
            ioctlsocket(both[i], FIONBIO, &mode) != 0) {
            closesocket(a);
            closesocket(b);
            return -EIO;
        }
    }
    if (out_a) *out_a = (int)a;
    if (out_b) *out_b = (int)b;
    return 0;
}

// Keeps a socket from every process this one starts (its handle not inheritable).
int host_keep_from_children(int fd) {
    if (fd < 0) return -1;
    return SetHandleInformation((HANDLE)(uintptr_t)(unsigned)fd, HANDLE_FLAG_INHERIT, 0) ? 0 : -1;
}

// A security descriptor (LocalFree'd by the caller) whose DACL lets only this process's user in, inherited by nothing
// above it: Windows' 0600/0700 for the station's private sockets, pipes and directories. NULL when it cannot be made.
void *host_owner_only_security(void) {
    HANDLE token = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    DWORD need = 0;
    (void)GetTokenInformation(token, TokenUser, NULL, 0, &need);
    TOKEN_USER *user = need ? (TOKEN_USER *)LocalAlloc(LPTR, need) : NULL;
    wchar_t *sid = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    if (user && GetTokenInformation(token, TokenUser, user, need, &need) && ConvertSidToStringSidW(user->User.Sid, &sid)) {
        static const wchar_t head[] = L"D:P(A;OICI;FA;;;";
        wchar_t sddl[256];
        size_t h = wcslen(head), n = wcslen(sid);
        if (h + n + 2 <= sizeof sddl / sizeof sddl[0]) {
            wmemcpy(sddl, head, h);
            wmemcpy(sddl + h, sid, n);
            sddl[h + n] = L')';
            sddl[h + n + 1] = L'\0';
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, NULL)) sd = NULL;
        }
    }
    if (sid) LocalFree(sid);
    if (user) LocalFree(user);
    CloseHandle(token);
    return sd;
}

// Process groups are macOS's question alone (child.pion): never empty here.
int host_macos_pgrp_is_empty(int pgid) {
    (void)pgid;
    return 0;
}
#else
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/socket.h>
#include <unistd.h>

// Half-closes the write side of a stream socket. On BSD/macOS, shutdown(SHUT_WR)
// returns ENOTCONN if the peer has already closed; treat only ENOTCONN as benign.
int host_shutdown_write(int fd) {
    if (shutdown(fd, SHUT_WR) == 0) return 0;
    return errno == ENOTCONN ? 0 : -1;
}

// Creates a private connected AF_UNIX SOCK_STREAM pair with FD_CLOEXEC (and SO_NOSIGPIPE on macOS).
// When nonblock != 0, sets O_NONBLOCK on both descriptors.
int host_socketpair(int *out_a, int *out_b, int nonblock) {
    int fds[2];
#ifdef __APPLE__
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) < 0) return -errno;
    int yes = 1;
    for (int i = 0; i < 2; ++i) {
        if (fcntl(fds[i], F_SETFD, FD_CLOEXEC) < 0) {
            int e = -errno;
            close(fds[0]);
            close(fds[1]);
            return e;
        }
        if (nonblock) {
            int fl = fcntl(fds[i], F_GETFL, 0);
            if (fl < 0 || fcntl(fds[i], F_SETFL, fl | O_NONBLOCK) < 0) {
                int e = -errno;
                close(fds[0]);
                close(fds[1]);
                return e;
            }
        }
        (void)setsockopt(fds[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    }
#else
    int flags = SOCK_STREAM | SOCK_CLOEXEC | (nonblock ? SOCK_NONBLOCK : 0);
    if (socketpair(AF_UNIX, flags, 0, fds) < 0) return -errno;
#endif
    if (out_a) *out_a = fds[0];
    if (out_b) *out_b = fds[1];
    return 0;
}

// Keeps a descriptor from every process this one starts (FD_CLOEXEC). The runtime makes its sockets without it, and
// an agent that inherited the station's listener kept its port taking connections no one answered once the station
// had gone.
int host_keep_from_children(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

// Returns 1 ONLY on macOS when process group `pgid` has no remaining members
// (`kill(-pgid, 0) == -1 && errno == ESRCH`). Returns 0 on non-macOS platforms
// or whenever any member remains / signaling fails with a non-ESRCH error.
int host_macos_pgrp_is_empty(int pgid) {
#ifdef __APPLE__
    if (pgid <= 0) return 0;
    if (kill(-pgid, 0) != 0 && errno == ESRCH) return 1;
    return 0;
#else
    (void)pgid;
    return 0;
#endif
}
#endif
