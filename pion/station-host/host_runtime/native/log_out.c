#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

// Writes bytes to stderr: returns 0 on success, 1 on closed-stream error, 2 on transient error.
int host_write_stderr(const char *bytes, int length) {
    if (!bytes || length <= 0) return 0;
    HANDLE h = GetStdHandle(STD_ERROR_HANDLE);
    if (h == NULL || h == INVALID_HANDLE_VALUE) return 1;
    int off = 0;
    while (off < length) {
        DWORD wrote = 0;
        if (!WriteFile(h, bytes + off, (DWORD)(length - off), &wrote, NULL)) {
            DWORD err = GetLastError();
            if (err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA || err == ERROR_INVALID_HANDLE || err == ERROR_BAD_PIPE) {
                return 1;
            }
            return 2;
        }
        if (wrote == 0) return 1;
        off += (int)wrote;
    }
    return 0;
}

void host_name_thread(const char *name) { (void)name; }
#else
#include <errno.h>
#include <pthread.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif

// Writes bytes to stderr (fd 2): returns 0 on success, 1 on closed-stream error (EIO/EPIPE/EBADF), 2 on transient error.
int host_write_stderr(const char *bytes, int length) {
    if (!bytes || length <= 0) return 0;
    int off = 0;
    while (off < length) {
        ssize_t n = write(2, bytes + off, (size_t)(length - off));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EIO || errno == EPIPE || errno == EBADF) return 1;
            return 2;
        }
        if (n == 0) return 1;
        off += (int)n;
    }
    return 0;
}

// The system's name of this thread, cut to what Linux takes (15 bytes and the end). The main thread's is the process's
// name, which `ps` and the launcher show: left as it is.
void host_name_thread(const char *name) {
    if (!name || !name[0]) return;
    char cut[16];
    size_t n = strnlen(name, sizeof(cut) - 1);
    memcpy(cut, name, n);
    cut[n] = '\0';
#ifdef __APPLE__
    if (!pthread_main_np()) (void)pthread_setname_np(cut);
#elif defined(__linux__)
    if ((pid_t)syscall(SYS_gettid) != getpid()) (void)pthread_setname_np(pthread_self(), cut);
#endif
}
#endif
