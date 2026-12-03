// Socket, wake, and no-symlink streaming file helpers for host_mesh.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/event.h>
#else
#include <sys/eventfd.h>
#endif
#include <sys/socket.h>
#include <sys/stat.h>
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

int mesh_wake_new(void) {
#ifdef __APPLE__
  int kq = kqueue();
  if (kq < 0) return -1;
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
  struct kevent ev;
  EV_SET(&ev, 1, EVFILT_USER, EV_ADD | EV_CLEAR, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(kq); return -1; }
  return kq;
#else
  return eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
#endif
}

void mesh_wake_signal(int fd) {
#ifdef __APPLE__
  if (fd < 0) return;
  struct kevent ev;
  EV_SET(&ev, 1, EVFILT_USER, 0, NOTE_TRIGGER, 0, NULL);
  while (kevent(fd, &ev, 1, NULL, 0, NULL) < 0 && errno == EINTR) {}
#else
  uint64_t one = 1;
  while (write(fd, &one, sizeof(one)) < 0 && errno == EINTR) {}
#endif
}

// Walks every segment of `rel` starting from trusted `base_dir` using
// openat(..., O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC) so no intermediate
// workspace, session, or subdirectory can ever traverse a symlink.
static int open_parent_dir_nofollow(const char *base_dir, const char *rel, int create_dirs, char *leaf_out, size_t leaf_cap) {
  if (!base_dir || !rel || rel[0] == '\0' || rel[0] == '/') return -1;
  int dirfd = open(base_dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (dirfd < 0) return -1;
  const char *p = rel;
  while (1) {
    const char *slash = strchr(p, '/');
    if (!slash) {
      size_t len = strlen(p);
      if (len == 0 || len >= leaf_cap || strcmp(p, ".") == 0 || strcmp(p, "..") == 0) {
        close(dirfd);
        return -1;
      }
      memcpy(leaf_out, p, len + 1);
      return dirfd;
    }
    size_t len = (size_t)(slash - p);
    if (len == 0 || len >= 256) {
      close(dirfd);
      return -1;
    }
    char seg[256];
    memcpy(seg, p, len);
    seg[len] = '\0';
    if (strcmp(seg, ".") == 0 || strcmp(seg, "..") == 0) {
      close(dirfd);
      return -1;
    }
    int next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (next < 0 && errno == ENOENT && create_dirs) {
      if (mkdirat(dirfd, seg, 0700) == 0 || errno == EEXIST) {
        next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
      }
    }
    close(dirfd);
    if (next < 0) return -1;
    dirfd = next;
    p = slash + 1;
  }
}

int mesh_open_rel_nofollow(const char *base_dir, const char *rel, int for_write, int create_dirs) {
  char leaf[256];
  int dirfd = open_parent_dir_nofollow(base_dir, rel, create_dirs, leaf, sizeof(leaf));
  if (dirfd < 0) return -1;
  int flags = (for_write ? (O_RDWR | O_CREAT) : O_RDONLY) | O_NOFOLLOW | O_CLOEXEC;
  int fd = openat(dirfd, leaf, flags, 0600);
  close(dirfd);
  if (fd < 0) return -1;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1;
  }
  return fd;
}

int mesh_pwrite_fd(int fd, const char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  int total = 0;
  while (total < len) {
    ssize_t n = pwrite(fd, buf + total, (size_t)(len - total), (off_t)(offset + total));
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    total += (int)n;
  }
  return total;
}

int mesh_pread_fd(int fd, char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  ssize_t n;
  do {
    n = pread(fd, buf, (size_t)len, (off_t)offset);
  } while (n < 0 && errno == EINTR);
  return (int)n;
}

int64_t mesh_file_size_fd(int fd) {
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
  return (int64_t)st.st_size;
}

int mesh_ftruncate_fd(int fd, int64_t size) {
  return ftruncate(fd, (off_t)size) == 0 ? 0 : -1;
}

int mesh_close_fd(int fd) {
  return close(fd);
}

int mesh_rename_rel_nofollow(const char *base_dir, const char *src_rel, const char *dst_rel) {
  char src_leaf[256];
  char dst_leaf[256];
  int src_dir = open_parent_dir_nofollow(base_dir, src_rel, 0, src_leaf, sizeof(src_leaf));
  if (src_dir < 0) return -1;
  int dst_dir = open_parent_dir_nofollow(base_dir, dst_rel, 1, dst_leaf, sizeof(dst_leaf));
  if (dst_dir < 0) {
    close(src_dir);
    return -1;
  }
  int rc = renameat(src_dir, src_leaf, dst_dir, dst_leaf);
  close(src_dir);
  close(dst_dir);
  return rc == 0 ? 0 : -1;
}

int mesh_unlink_rel_nofollow(const char *base_dir, const char *rel) {
  char leaf[256];
  int dirfd = open_parent_dir_nofollow(base_dir, rel, 0, leaf, sizeof(leaf));
  if (dirfd < 0) return -1;
  int rc = unlinkat(dirfd, leaf, 0);
  close(dirfd);
  return rc == 0 ? 0 : -1;
}

int mesh_symlink_test(const char *target, const char *linkpath) {
  return symlink(target, linkpath) == 0 ? 0 : -1;
}

int mesh_open_fds(void) {
#ifdef __APPLE__
  int cap = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (cap <= 0) return -1;
  for (int attempt = 0; attempt < 4; ++attempt) {
    if (cap > 64 * 1024 * 1024) return -1;
    int alloc = cap + 16 * (int)sizeof(struct proc_fdinfo);
    void *buf = malloc((size_t)alloc);
    if (!buf) return -1;
    int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, buf, alloc);
    free(buf);
    if (got <= 0) return -1;
    if (got < alloc) return got / (int)sizeof(struct proc_fdinfo);
    cap = alloc * 2;
  }
  return -1;
#else
  DIR *d = opendir("/proc/self/fd");
  if (!d) return -1;
  int count = 0;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (ent->d_name[0] != '.') count++;
  }
  closedir(d);
  // Subtract 1 for the DIR fd opened by opendir itself.
  return count > 0 ? count - 1 : 0;
#endif
}

// The write end of `pid`'s stdin pipe among this process' descriptors (presence_tools.pion), made non-blocking so a
// child that stops reading (or a grandchild of another session holding the pipe) never holds its writer: -1 when not
// found. Asked right after the spawn, while the child's fd 0 is still the pipe std/proc gave it.
int mesh_stdin_writer_of(int pid) {
  int found = -1;
#ifdef __APPLE__
  struct pipe_fdinfo theirs;
  if (proc_pidfdinfo(pid, 0, PROC_PIDFDPIPEINFO, &theirs, sizeof theirs) != (int)sizeof theirs) return -1;
  int alloc = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (alloc <= 0 || alloc > 64 * 1024 * 1024) return -1;
  alloc += 16 * (int)sizeof(struct proc_fdinfo);
  struct proc_fdinfo *fds = malloc((size_t)alloc);
  if (!fds) return -1;
  int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, fds, alloc);
  for (int i = 0; got > 0 && i < got / (int)sizeof(struct proc_fdinfo); ++i) {
    struct pipe_fdinfo mine;
    if (fds[i].proc_fdtype != PROX_FDTYPE_PIPE || fds[i].proc_fd < 3) continue;
    if (proc_pidfdinfo(getpid(), fds[i].proc_fd, PROC_PIDFDPIPEINFO, &mine, sizeof mine) != (int)sizeof mine) continue;
    if (mine.pipeinfo.pipe_handle == theirs.pipeinfo.pipe_peerhandle && (fcntl(fds[i].proc_fd, F_GETFL) & O_ACCMODE) == O_WRONLY) { found = fds[i].proc_fd; break; }
  }
  free(fds);
#else
  char path[64];
  struct stat theirs;
  snprintf(path, sizeof path, "/proc/%d/fd/0", pid);
  if (stat(path, &theirs) != 0 || !S_ISFIFO(theirs.st_mode)) return -1;
  DIR *d = opendir("/proc/self/fd");
  if (!d) return -1;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    int fd = atoi(ent->d_name);
    struct stat mine;
    if (fd < 3 || fd == dirfd(d) || fstat(fd, &mine) != 0) continue;
    if (mine.st_dev == theirs.st_dev && mine.st_ino == theirs.st_ino && (fcntl(fd, F_GETFL) & O_ACCMODE) == O_WRONLY) { found = fd; break; }
  }
  closedir(d);
#endif
  if (found < 0) return -1;
  int fl = fcntl(found, F_GETFL);
  if (fl < 0 || fcntl(found, F_SETFL, fl | O_NONBLOCK) != 0) return -1;
  return found;
}

// What of `len` bytes went into a non-blocking pipe: >0 written, 0 none for now (full), -1 broken.
int mesh_write_some(int fd, const char *buf, int len) {
  for (;;) {
    ssize_t n = write(fd, buf, (size_t)len);
    if (n >= 0) return (int)n;
    if (errno == EINTR) continue;
    return errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -1;
  }
}

// Waits until `fd` takes more or `ms` passed.
void mesh_wait_writable(int fd, int ms) {
  struct pollfd p = { .fd = fd, .events = POLLOUT };
  (void)poll(&p, 1, ms);
}
