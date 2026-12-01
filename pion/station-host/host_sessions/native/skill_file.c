// The same opened file supplies the sharing mode, size and Markdown bytes.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

void *host_skill_file(const char *root, const char *relative, int contents, int *length) {
    int parent = open(root, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (parent < 0) return NULL;
    struct open_how how = {
        .flags = O_RDONLY | O_CLOEXEC | O_NONBLOCK,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS,
    };
    int fd = syscall(SYS_openat2, parent, relative, &how, sizeof(how));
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
