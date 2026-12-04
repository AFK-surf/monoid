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
