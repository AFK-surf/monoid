// The same opened file supplies the sharing mode, size and Markdown bytes.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>
#ifndef __APPLE__
#include <linux/openat2.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
// Single-syscall lookup from the pinned root dirfd using Darwin's O_NOFOLLOW_ANY and
// O_RESOLVE_BENEATH, plus F_GETPATH verification against the canonical root path.
static int open_beneath_nofollow(int parent, const char *relative) {
    if (!relative || relative[0] == '\0' || relative[0] == '/') return -1;
    const char *p = relative;
    while (*p != '\0') {
        const char *slash = strchr(p, '/');
        size_t len = slash ? (size_t)(slash - p) : strlen(p);
        if (len == 0 || len >= NAME_MAX) return -1;
        if ((len == 1 && p[0] == '.') || (len == 2 && p[0] == '.' && p[1] == '.')) return -1;
        if (!slash) break;
        p = slash + 1;
        if (*p == '\0') return -1;
    }
#if !defined(O_NOFOLLOW_ANY) || !defined(O_RESOLVE_BENEATH)
#error "macOS build requires O_NOFOLLOW_ANY and O_RESOLVE_BENEATH for fail-closed skill_file lookup"
#endif
    int fd = openat(parent, relative, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH);
    if (fd < 0) return -1;
    char root_path[PATH_MAX];
    char file_path[PATH_MAX];
    if (fcntl(parent, F_GETPATH, root_path) != 0 || fcntl(fd, F_GETPATH, file_path) != 0) {
        close(fd);
        return -1;
    }
    size_t rlen = strlen(root_path);
    while (rlen > 1 && root_path[rlen - 1] == '/') rlen--;
    int beneath = (rlen == 1 && root_path[0] == '/')
        ? (file_path[0] == '/' && file_path[1] != '\0')
        : (strncmp(file_path, root_path, rlen) == 0 && file_path[rlen] == '/' && file_path[rlen + 1] != '\0');
    if (!beneath) {
        close(fd);
        return -1;
    }
    return fd;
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

int host_disk_space(const char *path, int64_t *out_free, int64_t *out_total) {
    if (out_free) *out_free = 0;
    if (out_total) *out_total = 0;
    if (!path || !path[0]) return -1;
    struct statvfs st;
    if (statvfs(path, &st) != 0) return -1;
    uint64_t frsize = st.f_frsize ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    if (out_free) *out_free = (int64_t)((uint64_t)st.f_bavail * frsize);
    if (out_total) *out_total = (int64_t)((uint64_t)st.f_blocks * frsize);
    return 0;
}
