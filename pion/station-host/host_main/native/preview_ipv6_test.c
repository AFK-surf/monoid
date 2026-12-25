// Test-only IPv6 loopback ([::1]:0, IPV6_V6ONLY=1) listener helper for host_main preview tests.
#include <stdint.h>
#include <string.h>

#ifndef _WIN32
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

// Binds an IPv6-only loopback TCP listener on [::1]:0.
// Returns >=0 listener fd (writing bound port to *out_port), -2 if IPv6 loopback is unavailable, -1 on error.
int host_test_tcp_listen_ipv6_loopback(int *out_port) {
  if (!out_port) return -1;
  *out_port = 0;
  int fd = socket(AF_INET6, SOCK_STREAM, 0);
  if (fd < 0) {
    return (errno == EAFNOSUPPORT || errno == EPROTONOSUPPORT) ? -2 : -1;
  }
  (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
#ifdef IPV6_V6ONLY
  (void)setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &yes, sizeof(yes));
#endif
  struct sockaddr_in6 addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin6_family = AF_INET6;
  addr.sin6_port = 0;
  addr.sin6_addr = in6addr_loopback;
  if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
    int e = errno;
    close(fd);
    return (e == EADDRNOTAVAIL || e == EAFNOSUPPORT) ? -2 : -1;
  }
  if (listen(fd, 8) != 0) {
    close(fd);
    return -1;
  }
  struct sockaddr_in6 bound;
  socklen_t blen = sizeof(bound);
  if (getsockname(fd, (struct sockaddr *)&bound, &blen) != 0) {
    close(fd);
    return -1;
  }
  *out_port = (int)ntohs(bound.sin6_port);
  return fd;
}
#else
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>

int host_test_tcp_listen_ipv6_loopback(int *out_port) {
  if (!out_port) return -1;
  *out_port = 0;
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return -1;
  SOCKET s = WSASocketW(AF_INET6, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) {
    int e = WSAGetLastError();
    return (e == WSAEAFNOSUPPORT || e == WSAEPROTONOSUPPORT) ? -2 : -1;
  }
  if ((uint64_t)s > 0x7FFFFFFFULL) {
    closesocket(s);
    return -1;
  }
  DWORD yes = 1;
  (void)setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (const char *)&yes, (int)sizeof(yes));
  struct sockaddr_in6 addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin6_family = AF_INET6;
  addr.sin6_port = 0;
  if (InetPtonA(AF_INET6, "::1", &addr.sin6_addr) != 1) {
    closesocket(s);
    return -1;
  }
  if (bind(s, (const struct sockaddr *)&addr, (int)sizeof(addr)) != 0) {
    int e = WSAGetLastError();
    closesocket(s);
    return (e == WSAEADDRNOTAVAIL || e == WSAEAFNOSUPPORT) ? -2 : -1;
  }
  if (listen(s, 8) != 0) {
    closesocket(s);
    return -1;
  }
  struct sockaddr_in6 bound;
  int blen = (int)sizeof(bound);
  if (getsockname(s, (struct sockaddr *)&bound, &blen) != 0) {
    closesocket(s);
    return -1;
  }
  *out_port = (int)ntohs(bound.sin6_port);
  return (int)s;
}
#endif
