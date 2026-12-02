#include <errno.h>
#include <sys/socket.h>

// Half-closes the write side of a stream socket. On BSD/macOS, shutdown(SHUT_WR)
// returns ENOTCONN if the peer has already closed; treat only ENOTCONN as benign.
int host_shutdown_write(int fd) {
    if (shutdown(fd, SHUT_WR) == 0) return 0;
    return errno == ENOTCONN ? 0 : -1;
}
