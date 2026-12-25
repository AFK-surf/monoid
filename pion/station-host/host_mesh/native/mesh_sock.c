// Child stdin, file, interface and stderr helpers for host_mesh.
#ifndef _WIN32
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
#endif
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int mesh_abort_rst(int fd) {
  struct linger lg;
  lg.l_onoff = 1;
  lg.l_linger = 0;
  (void)setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, sizeof(lg));
  return close(fd);
}

// Raise AF_UNIX SO_SNDBUF on both ends; macOS defaults to 8 KiB and Unix stream capacity is governed by the sender.
int mesh_set_buf_pair(int a, int b, int bytes) {
  if (bytes <= 0) return -1;
  int r1 = setsockopt(a, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes));
  int r2 = setsockopt(b, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes));
  return (r1 == 0 && r2 == 0) ? 0 : -1;
}

int mesh_get_sock_buf(int fd, int is_rcv) {
  int val = 0;
  socklen_t len = (socklen_t)sizeof(val);
  int opt = is_rcv ? SO_RCVBUF : SO_SNDBUF;
  if (getsockopt(fd, SOL_SOCKET, opt, &val, &len) != 0) return -1;
  return val;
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

// A writer's blocking write is Windows' alone (its pipe is std/proc's): nothing to call off here.
int mesh_io_thread_self(void) { return 0; }
void mesh_io_cancel(int thread) { (void)thread; }
void mesh_io_thread_close(int thread) { (void)thread; }

// Non-blocking fd-verified regular-file write (zero stat->open TOCTOU on FIFOs/special files).
// Returns 0 on success (*out_size set), -2 ENOENT, -3 EACCES/EPERM, -5 non-regular/FIFO, -1 other IO error.
int mesh_write_regular_file(
    const char *path,
    const char *data,
    int64_t len,
    int mode,
    int append,
    int64_t *out_size) {
  if (out_size) *out_size = 0;
  if (!path || len < 0) return -1;
  int flags = O_WRONLY | O_CREAT | O_NONBLOCK | (append ? O_APPEND : 0);
  int fd = open(path, flags, (mode_t)mode);
  if (fd < 0) {
    int e = errno;
    if (e == ENOENT) return -2;
    if (e == EACCES || e == EPERM) return -3;
    if (e == ENXIO || e == EISDIR) return -5;
    return -1;
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -5;
  }
  if (!append) {
    if (ftruncate(fd, 0) != 0) {
      close(fd);
      return -1;
    }
  }
  int64_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, data + off, (size_t)(len - off));
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (n == 0) {
      close(fd);
      return -1;
    }
    off += (int64_t)n;
  }
  if (fstat(fd, &st) != 0) {
    close(fd);
    return -1;
  }
  if (out_size) *out_size = (int64_t)st.st_size;
  close(fd);
  return 0;
}
#else
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <errno.h>
#include <io.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static SOCKET mesh_sock(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

int mesh_abort_rst(int fd) {
  struct linger lg;
  lg.l_onoff = 1;
  lg.l_linger = 0;
  (void)setsockopt(mesh_sock(fd), SOL_SOCKET, SO_LINGER, (const char *)&lg, (int)sizeof(lg));
  return closesocket(mesh_sock(fd)) == 0 ? 0 : -1;
}

// Windows host_socketpair is a loopback TCP pair, so raise both send and receive buffers.
int mesh_set_buf_pair(int a, int b, int bytes) {
  if (bytes <= 0) return -1;
  int r1 = setsockopt(mesh_sock(a), SOL_SOCKET, SO_SNDBUF, (const char *)&bytes, (int)sizeof(bytes));
  int r2 = setsockopt(mesh_sock(a), SOL_SOCKET, SO_RCVBUF, (const char *)&bytes, (int)sizeof(bytes));
  int r3 = setsockopt(mesh_sock(b), SOL_SOCKET, SO_SNDBUF, (const char *)&bytes, (int)sizeof(bytes));
  int r4 = setsockopt(mesh_sock(b), SOL_SOCKET, SO_RCVBUF, (const char *)&bytes, (int)sizeof(bytes));
  return (r1 == 0 && r2 == 0 && r3 == 0 && r4 == 0) ? 0 : -1;
}

int mesh_get_sock_buf(int fd, int is_rcv) {
  int val = 0;
  int len = (int)sizeof(val);
  int opt = is_rcv ? SO_RCVBUF : SO_SNDBUF;
  if (getsockopt(mesh_sock(fd), SOL_SOCKET, opt, (char *)&val, &len) != 0) return -1;
  return val;
}

static wchar_t *mesh_wide(const char *utf8, size_t len) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, NULL, 0);
  if (n <= 0 && len) return NULL;
  wchar_t *w = malloc(((size_t)n + 1) * sizeof(wchar_t));
  if (!w) return NULL;
  if (len && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, w, n) != n) { free(w); return NULL; }
  w[n] = L'\0';
  return w;
}

static HANDLE mesh_handle(int fd) {
  intptr_t h = fd >= 0 ? _get_osfhandle(fd) : -1;
  return h == -1 || h == -2 ? INVALID_HANDLE_VALUE : (HANDLE)h;
}

// A child's stdin pipe is std/proc's own handle on Windows (proc_win.c), never one of this process's descriptors to
// find by pid: none (presence_tools.pion writes through pion_proc_write there).
int mesh_stdin_writer_of(int pid) {
  (void)pid;
  return -1;
}

// What of `len` bytes went into a descriptor's pipe: >0 written, 0 none for now (full, PIPE_NOWAIT), -1 broken.
int mesh_write_some(int fd, const char *buf, int len) {
  HANDLE h = mesh_handle(fd);
  if (h == INVALID_HANDLE_VALUE || len < 0) return -1;
  DWORD n = 0;
  if (!WriteFile(h, buf, (DWORD)len, &n, NULL)) return -1;
  return (int)n;
}

// Windows tells no pipe's room to take more: `ms` waited (the caller's bound, a full pipe's).
void mesh_wait_writable(int fd, int ms) {
  (void)fd;
  if (ms > 0) Sleep((DWORD)ms);
}

// The calling thread, for another to call off its blocking write (pion_proc_write's WriteFile on std/proc's pipe,
// which a grandchild still holding the pipe's other end may never read): a handle of its own, 0 when none. (A
// handle's value fits in 32 bits, as Windows keeps it for 32-bit processes.)
int mesh_io_thread_self(void) {
  HANDLE t = NULL;
  if (!DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), &t, THREAD_TERMINATE, FALSE, 0))
    return 0;
  return (int)(intptr_t)t;
}

// Calls off what `thread` waits on in a synchronous write or read (its WriteFile fails ERROR_OPERATION_ABORTED).
void mesh_io_cancel(int thread) {
  if (thread != 0) (void)CancelSynchronousIo((HANDLE)(intptr_t)thread);
}

void mesh_io_thread_close(int thread) {
  if (thread != 0) CloseHandle((HANDLE)(intptr_t)thread);
}

int mesh_write_regular_file(
    const char *path,
    const char *data,
    int64_t len,
    int mode,
    int append,
    int64_t *out_size) {
  (void)mode;
  if (out_size) *out_size = 0;
  if (!path || len < 0) return -1;
  wchar_t *w = mesh_wide(path, strlen(path));
  if (!w) return -1;
  DWORD access = append ? FILE_APPEND_DATA : GENERIC_WRITE;
  HANDLE h = CreateFileW(
      w,
      access,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      NULL,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return -2;
    if (e == ERROR_ACCESS_DENIED) return -3;
    return -1;
  }
  if (GetFileType(h) != FILE_TYPE_DISK) {
    CloseHandle(h);
    return -5;
  }
  if (!append) {
    if (!SetEndOfFile(h)) {
      CloseHandle(h);
      return -1;
    }
  }
  int64_t off = 0;
  while (off < len) {
    DWORD chunk = (len - off > 0x7fffffff) ? 0x7fffffff : (DWORD)(len - off);
    DWORD written = 0;
    if (!WriteFile(h, data + off, chunk, &written, NULL) || written == 0) {
      CloseHandle(h);
      return -1;
    }
    off += (int64_t)written;
  }
  LARGE_INTEGER sz;
  if (!GetFileSizeEx(h, &sz)) {
    CloseHandle(h);
    return -1;
  }
  if (out_size) *out_size = (int64_t)sz.QuadPart;
  CloseHandle(h);
  return 0;
}
#endif

// List active OS IPv4 interfaces (`<name>|<addr>|<netmask>|<internal>\n`) for LAN/tailnet discovery.
#ifndef _WIN32
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
int mesh_list_ipv4_interfaces(char *out, int out_cap) {
  if (!out || out_cap <= 0) return -1;
  out[0] = '\0';
  struct ifaddrs *first = NULL;
  if (getifaddrs(&first) != 0) return 0;
  int pos = 0;
  for (struct ifaddrs *it = first; it; it = it->ifa_next) {
    if (!it->ifa_name || !it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
    if ((it->ifa_flags & (IFF_UP | IFF_RUNNING)) != (IFF_UP | IFF_RUNNING)) continue;
    char ip[INET_ADDRSTRLEN], mask[INET_ADDRSTRLEN] = "";
    if (!inet_ntop(AF_INET, &((struct sockaddr_in *)it->ifa_addr)->sin_addr, ip, sizeof ip)) continue;
    if (it->ifa_netmask && it->ifa_netmask->sa_family == AF_INET && !inet_ntop(AF_INET, &((struct sockaddr_in *)it->ifa_netmask)->sin_addr, mask, sizeof mask)) mask[0] = '\0';
    int n = snprintf(out + pos, (size_t)(out_cap - pos), "%s|%s|%s|%d\n", it->ifa_name, ip, mask, (it->ifa_flags & IFF_LOOPBACK) ? 1 : 0);
    if (n < 0 || pos + n >= out_cap) break;
    pos += n;
  }
  freeifaddrs(first);
  return pos;
}
#else
#include <ws2tcpip.h>
#include <iphlpapi.h>
int mesh_list_ipv4_interfaces(char *out, int out_cap) {
  if (!out || out_cap <= 0) return -1;
  out[0] = '\0';
  ULONG sz = 16384;
  IP_ADAPTER_ADDRESSES *buf = (IP_ADAPTER_ADDRESSES *)malloc(sz);
  if (!buf) return 0;
  ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &sz);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    free(buf);
    if (!(buf = (IP_ADAPTER_ADDRESSES *)malloc(sz))) return 0;
    rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &sz);
  }
  int pos = 0;
  for (IP_ADAPTER_ADDRESSES *ad = (rc == NO_ERROR ? buf : NULL); ad; ad = ad->Next) {
    if (ad->OperStatus != IfOperStatusUp || !ad->FriendlyName) continue;
    int need = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ad->FriendlyName, -1, NULL, 0, NULL, NULL);
    if (need <= 1) continue;
    char *name = (char *)malloc((size_t)need);
    if (!name) continue;
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ad->FriendlyName, -1, name, need, NULL, NULL) <= 0) { free(name); continue; }
    int internal = (ad->IfType == IF_TYPE_SOFTWARE_LOOPBACK) ? 1 : 0;
    for (IP_ADAPTER_UNICAST_ADDRESS *ua = ad->FirstUnicastAddress; ua; ua = ua->Next) {
      if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
      char ip[INET_ADDRSTRLEN];
      if (!inet_ntop(AF_INET, &((struct sockaddr_in *)ua->Address.lpSockaddr)->sin_addr, ip, sizeof ip)) continue;
      int n = snprintf(out + pos, (size_t)(out_cap - pos), "%s|%s||%d\n", name, ip, internal);
      if (n < 0 || pos + n >= out_cap) break;
      pos += n;
    }
    free(name);
  }
  free(buf);
  return pos;
}
#endif
