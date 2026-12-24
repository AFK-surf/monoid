#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <limits.h>
#include <errno.h>
enum { CONNECT = 1, MESSAGE, RR_OUT, RR_ERR, EXITED, EOF_OUT, EOF_ERR, FLUSH, DISCONNECT, TICK, FAULT, FULL };
int vt_start(int, int);
void vt_drop(void);
void vt_write(const uint8_t *, int);
int vt_resize(int, int);
#define CHUNK 65536
// How long a chunk that found the disk full waits before it is written again: doubled each time, from the first to the last.
#define FULL_FIRST_MS 50
#define FULL_LAST_MS 1000
