# host_runtime

## Windows

On Windows (each package's `[link.windows]` and its native files' `_WIN32` halves, linking Windows' system libraries
alone) every descriptor the runtime polls or closes is a Winsock SOCKET (pion_rt.c: WSAPoll, closesocket), never a CRT
descriptor or a HANDLE. What Unix waits on as a descriptor (a process's exit, a directory's changes, console events,
the run directory's lock, held by a file of its own, `host.lock`) is one end of `host_socketpair` (a loopback TCP pair
whose accepted end is checked to be the one dialed), its other end kept by a thread that writes a byte when that
happens and lets go of what it holds once the poller's end is closed. The shell adopts no listening descriptor there
(host_native `sock_listen_local`); an SSH grant's agent is a named pipe carried to an AF_UNIX listener in its private
directory (host_vault `run_socket.c`). Private files, directories, pipes and sockets take
`host_owner_only_security`'s DACL in place of 0600 and 0700.
