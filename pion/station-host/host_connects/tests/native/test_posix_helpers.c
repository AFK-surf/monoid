#if defined(__linux__)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#endif
#include <stdlib.h>

void hc_disable_adb_if_unset(void) {
    const char *cur = getenv("STILLFAIL_ADB");
    if (cur != NULL && cur[0] != '\0') return;
#if defined(_WIN32)
    _putenv_s("STILLFAIL_ADB", "C:\\nonexistent-stillfail-adb.exe");
#else
    setenv("STILLFAIL_ADB", "/nonexistent-stillfail-adb", 1);
#endif
}

int hc_open_wronly_retry(const char *path) {
#if defined(__linux__)
    int fd;
    do {
        fd = open(path, O_WRONLY);
    } while (fd < 0 && errno == EINTR);
    if (fd >= 0) return fd;
    return -errno;
#else
    (void)path;
    return -1;
#endif
}

int hc_signal_fifo(const char *path, const char *buf, int len) {
#if defined(__linux__)
    int fd = hc_open_wronly_retry(path);
    if (fd < 0) return fd;
    int off = 0;
    while (off < len) {
        ssize_t n;
        do {
            n = write(fd, buf + off, (size_t)(len - off));
        } while (n < 0 && errno == EINTR);
        if (n < 0) {
            int err = errno;
            close(fd);
            return -err;
        }
        off += (int)n;
    }
    int crc = close(fd);
    if (crc < 0 && errno != EINTR) return -errno;
    return 0;
#else
    (void)path;
    (void)buf;
    (void)len;
    return -1;
#endif
}

int hc_write_fd_errno(int fd, const char *buf, int len) {
#if defined(__linux__)
    ssize_t n = write(fd, buf, (size_t)len);
    if (n >= 0) return (int)n;
    return -errno;
#else
    (void)fd;
    (void)buf;
    (void)len;
    return -1;
#endif
}

int hc_errno_epipe(void) {
#if defined(__linux__)
    return EPIPE;
#else
    return 32;
#endif
}

#if defined(__linux__)
#include <dirent.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <sys/socket.h>
#endif

// Positive values identify the local port of the proxy's upstream socket.
// A negative value reports the first failed operation. Never retry close.
int hc_reset_upstream(int fd) {
#if defined(__linux__)
    struct sockaddr_in peer = {0};
    socklen_t len = sizeof(peer);
    struct linger reset = {1, 0};
    int err = 0;
    if (getpeername(fd, (struct sockaddr *)&peer, &len) < 0) err = errno;
    if (setsockopt(fd, SOL_SOCKET, SO_LINGER, &reset, sizeof(reset)) < 0 && !err) err = errno;
    if (close(fd) < 0 && !err) err = errno;
    return err ? -err : ntohs(peer.sin_port);
#else
    (void)fd;
    return -1;
#endif
}

// Only on failure. Inspect the receiving socket without consuming its pending error.
void hc_dump_paused_upstream(int port) {
#if defined(__linux__)
    DIR *fds = opendir("/proc/self/fdinfo");
    if (!fds) { perror("open fdinfo"); return; }
    struct dirent *entry;
    int receiver = -1;
    while ((entry = readdir(fds))) {
        if (entry->d_name[0] == '.') continue;
        int fd = atoi(entry->d_name);
        struct sockaddr_in addr = {0};
        socklen_t len = sizeof(addr);
        if (getsockname(fd, (struct sockaddr *)&addr, &len) == 0 &&
            addr.sin_family == AF_INET && ntohs(addr.sin_port) == port) {
            receiver = fd;
            break;
        }
    }
    struct pollfd p = {receiver, 0, 0};
    unsigned char info[256] = {0};
    socklen_t len = sizeof(info);
    int state = getsockopt(receiver, IPPROTO_TCP, TCP_INFO, info, &len) == 0 ? info[0] : -1;
    int events = poll(&p, 1, 0) >= 0 ? p.revents : -1;
    int interest = -1;
    rewinddir(fds);
    while (receiver >= 0 && (entry = readdir(fds))) {
        if (entry->d_name[0] == '.') continue;
        char path[64], line[256];
        snprintf(path, sizeof(path), "/proc/self/fdinfo/%d", atoi(entry->d_name));
        FILE *file = fopen(path, "r");
        if (!file) continue;
        int fd;
        unsigned mask;
        while (fgets(line, sizeof(line), file)) {
            if (sscanf(line, "tfd: %d events: %x", &fd, &mask) == 2 && fd == receiver)
                interest = (int)mask;
        }
        fclose(file);
    }
    closedir(fds);
    fprintf(stderr, "agy-proxy-edge: receiver=%d interest=%d revents=%d tcp_state=%d\n",
            receiver, interest, events, state);
#else
    (void)port;
#endif
}
