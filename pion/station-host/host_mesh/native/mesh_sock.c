// Linux socket helpers for host_mesh: half-close FIN, RST abort, and small-buffer tuning.
#include <stdint.h>
#include <sys/socket.h>
#include <unistd.h>

int mesh_write_fin(int fd) {
  return shutdown(fd, SHUT_WR);
}

int mesh_abort_rst(int fd) {
  struct linger lg;
  lg.l_onoff = 1;
  lg.l_linger = 0;
  (void)setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, sizeof(lg));
  return close(fd);
}

int mesh_set_small_buf(int fd, int bytes) {
  return setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes)) == 0 ? 0 : -1;
}

int64_t mesh_socketpair(int buf_bytes) {
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) < 0) return -1;
  if (buf_bytes > 0) {
    (void)mesh_set_small_buf(pair[0], buf_bytes);
    (void)mesh_set_small_buf(pair[1], buf_bytes);
  }
  return ((int64_t)pair[0] << 32) | (uint32_t)pair[1];
}
