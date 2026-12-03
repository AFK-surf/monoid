#include <errno.h>
#include <fcntl.h>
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
