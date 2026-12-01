#include <stdint.h>
#include <sys/socket.h>
#include <unistd.h>

// Return a pair as scalars so the Pion test can move each end to its owner.
int64_t contract_pair(void) {
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) < 0) return -1;
  int size = 4096;
  for (int i = 0; i < 2; ++i) setsockopt(pair[i], SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
  return ((int64_t)pair[0] << 32) | (unsigned)pair[1];
}
int contract_fin(int fd) { return shutdown(fd, SHUT_WR); }

#include <fcntl.h>
#include <poll.h>
int contract_inherit(int fd) { return fcntl(fd, F_SETFD, 0); }
int contract_peer_eof(int fd) {
  struct pollfd p = { .fd = fd, .events = POLLIN };
  char ch;
  return poll(&p, 1, 2000) == 1 && read(fd, &ch, 1) == 0;
}
