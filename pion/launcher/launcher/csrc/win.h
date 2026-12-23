#pragma once
#define WIN32_LEAN_AND_MEAN
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
#include <winsock2.h>
wchar_t *wide(const char *);
HANDLE spawn(char **args, DWORD flags, HANDLE output, HANDLE error, DWORD *pid);
int sf_open_proxy(int id, SOCKET s);
void sf_stop_proxy(void);
int pipe_init(void);
int64_t sf_now(void);
int64_t sf_uptime_ms(void);
extern SOCKET listeners[2];
extern HANDLE successor;
#define CONTROL 10
#define MAX_NODES 4
#define RENEW_MS 20000
