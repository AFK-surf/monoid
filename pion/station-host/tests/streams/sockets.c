#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <sys/socket.h>
#include <unistd.h>

// Return a pair as scalars so the Pion test can move each end to its owner.
int64_t contract_pair(void) {
  int pair[2];
#ifdef __APPLE__
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) < 0) return -1;
  int yes = 1;
  for (int i = 0; i < 2; ++i) {
    if (fcntl(pair[i], F_SETFD, FD_CLOEXEC) < 0) {
      close(pair[0]);
      close(pair[1]);
      return -1;
    }
    setsockopt(pair[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  }
#else
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) < 0) return -1;
#endif
  int size = 4096;
  for (int i = 0; i < 2; ++i) setsockopt(pair[i], SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
  return ((int64_t)pair[0] << 32) | (unsigned)pair[1];
}
int contract_fin(int fd) { return shutdown(fd, SHUT_WR); }

int contract_inherit(int fd) { return fcntl(fd, F_SETFD, 0); }
int contract_peer_eof(int fd) {
  struct pollfd p = { .fd = fd, .events = POLLIN };
  char ch;
  return poll(&p, 1, 2000) == 1 && read(fd, &ch, 1) == 0;
}
