#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <poll.h>
#include <sys/syscall.h>
#include <sys/inotify.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

/* Only the runner named in the ready message may accept this connection. */
int host_runner_connect(const char *path, int runner) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (!path || strlen(path) >= sizeof addr.sun_path) return -1;
    strcpy(addr.sun_path, path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct timeval timeout = { .tv_sec = 2 };
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0 ||
        peer.pid != runner || peer.uid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

int host_runner_write(int fd, const char *line, long length) {
    while (length > 0) {
        ssize_t n = send(fd, line, length, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        line += n;
        length -= n;
    }
    return 0;
}

/* Wait for the authenticated runner to drop its manifest before another
 * runner with the same session ID can be started. The protocol's "done"
 * request is asynchronous while the CLI still has pipes to drain. */
int host_agent_exit_handle(int pid) {
    return syscall(SYS_pidfd_open, pid, 0);
}

int host_runner_exit_handle(int fd) {
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0)
        return -1;
    return host_agent_exit_handle(peer.pid);
}

void host_runner_wait_exit(int fd) {
    if (fd < 0) return;
    struct pollfd done = { .fd = fd, .events = POLLIN };
    int n;
    do { n = poll(&done, 1, 3000); } while (n < 0 && errno == EINTR);
    close(fd);
}

int host_agy_watch(const char *dir) {
    int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    if (fd < 0) return -1;
    if (inotify_add_watch(fd, dir, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE_SELF) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

int host_agy_changed(int fd) {
    char events[4096];
    int changed = 0;
    while (read(fd, events, sizeof events) > 0) changed = 1;
    return changed;
}
