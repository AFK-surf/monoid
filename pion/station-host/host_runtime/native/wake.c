// Linux adapter for the two socket operations absent from the pinned standard library.
#include <errno.h>
#include <stdint.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

int host_wake_new(void) { return eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK); }
void host_wake(int fd) {
  uint64_t one = 1;
  while (write(fd, &one, sizeof(one)) < 0 && errno == EINTR) {}
}
int host_write_fin(int fd) { return shutdown(fd, SHUT_WR); }

int host_mail_new(void) { return eventfd(0, EFD_SEMAPHORE | EFD_CLOEXEC | EFD_NONBLOCK); }
int host_mail_take(int fd) {
  uint64_t value;
  ssize_t n;
  do { n = read(fd, &value, sizeof(value)); } while (n < 0 && errno == EINTR);
  return n == sizeof(value);
}
