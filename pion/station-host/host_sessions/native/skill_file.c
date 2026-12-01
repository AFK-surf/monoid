// The same opened file supplies the sharing mode, size and Markdown bytes.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifndef __APPLE__
#include <linux/openat2.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
// Component-by-component O_NOFOLLOW traversal matching RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS.
static int open_beneath_nofollow(int parent, const char *relative) {
    if (!relative || relative[0] == '\0' || relative[0] == '/') return -1;
    int dirfd = fcntl(parent, F_DUPFD_CLOEXEC, 3);
    if (dirfd < 0) return -1;
    const char *p = relative;
    while (*p != '\0') {
        const char *slash = strchr(p, '/');
        size_t len = slash ? (size_t)(slash - p) : strlen(p);
        if (len == 0 || len >= NAME_MAX) { close(dirfd); return -1; }
        if ((len == 1 && p[0] == '.') || (len == 2 && p[0] == '.' && p[1] == '.')) {
            close(dirfd);
            return -1;
        }
        char seg[NAME_MAX + 1];
        memcpy(seg, p, len);
        seg[len] = '\0';
        if (!slash) {
            int fd = openat(dirfd, seg, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
            close(dirfd);
            return fd;
        }
        int next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        close(dirfd);
        if (next < 0) return -1;
        dirfd = next;
        p = slash + 1;
        if (*p == '\0') { close(dirfd); return -1; }
    }
    close(dirfd);
    return -1;
}
#endif

void *host_skill_file(const char *root, const char *relative, int contents, int *length) {
    int parent = open(root, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (parent < 0) return NULL;
#ifdef __APPLE__
    int fd = open_beneath_nofollow(parent, relative);
#else
    struct open_how how = {
        .flags = O_RDONLY | O_CLOEXEC | O_NONBLOCK,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS,
    };
    int fd = syscall(SYS_openat2, parent, relative, &how, sizeof(how));
#endif
    close(parent);
    if (fd < 0) return NULL;
    struct stat st;
    char *data = NULL;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0077) &&
        st.st_size >= 0 && st.st_size <= 512 * 1024) {
        size_t size = contents ? (size_t)st.st_size : 0;
        data = malloc(size + 1);
        size_t used = 0;
        while (data && used < size) {
            ssize_t n = read(fd, data + used, size - used);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) {
                free(data);
                data = NULL;
                break;
            }
            used += (size_t)n;
        }
        *length = (int)used;
    }
    close(fd);
    return data;
}
