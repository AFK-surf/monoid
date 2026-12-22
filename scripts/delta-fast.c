// Build the suffix array with divsufsort. Use the same 3-byte buckets and bsdiff matches as delta.ts
// to produce identical records, then deflate the records in 1 MiB chunks.
// delta.ts compiles it once (ensureNativeDelta) and hands it the old and made bytes and the runs it found, falling
// back to its own search where there is no C compiler or zlib. Where zlib's header is not installed (no zlib1g-dev),
// it compiles with -DDELTA_DLOPEN_ZLIB and loads the system's libz at run time (load_zlib). Where there is no libz at all
// (Windows), it compiles with -DDELTA_NO_ZLIB and only takes --raw-out: OUT (and CHUNKS) is then the records alone,
// undeflated, which delta.ts deflates in the same 1 MiB chunks (nativeChunksFiles). On Windows the files are read into
// memory rather than mapped, so none is held open once read (a mapped file can be neither deleted nor replaced there).
//   delta-fast [--raw-out] [--verify] OLD MADE RUNS OUT
//   delta-fast --files [--raw-out] [--verify] OLD MADE FILES OUT
//   delta-fast --check-only [--raw-out] OLD MADE CHUNKS
// RUNS: the runs found (wholeFiles, sameBlocks), in delta.ts's order (by made, but for a block sameBlocks followed back
// over a run found before it, which the search takes as delta.ts's does), 12 bytes each, little-endian
// { u32 made; u32 old; u32 len }; empty: none (the whole old blob sorted).
// FILES: the old blob's file ranges, 8 bytes each, little-endian { u32 at; u32 len } (empty: no wholeFiles, only
// sameBlocks); delta-fast computes wholeFiles and sameBlocks itself in C before sorting and searching.
// OUT: the delta's chunks { u32 raw_len; u32 packed_len; raw deflate }, without the header or the end chunk; with
// --raw-out, the records those chunks would inflate to, one after another.
#ifdef _WIN32
#define _CRT_SECURE_NO_WARNINGS
#endif
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef _WIN32
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
#if defined(DELTA_NO_ZLIB)
// (no zlib: only the stream's fields the code names, every zlib call refused (no_zlib) as main takes only --raw-out)
typedef unsigned char Bytef;
typedef unsigned int uInt;
typedef struct { const Bytef *next_in; uInt avail_in; Bytef *next_out; uInt avail_out; } z_stream;
#define Z_OK 0
#define Z_STREAM_END 1
#define Z_FINISH 4
#elif !defined(DELTA_DLOPEN_ZLIB)
#include <zlib.h>
#else
// zlib's ABI (1.2 and 1.3), without its header: deflateInit2_/inflateInit2_ are given ZLIB_VERSION and
// sizeof(z_stream), and refuse a libz of another major version or another z_stream, so a mismatch fails, never quietly.
#include <dlfcn.h>
typedef unsigned char Bytef;
typedef unsigned int uInt;
typedef unsigned long uLong;
typedef void *voidpf;
typedef voidpf (*alloc_func)(voidpf opaque, uInt items, uInt size);
typedef void (*free_func)(voidpf opaque, voidpf address);
struct internal_state;
typedef struct z_stream_s {
  const Bytef *next_in;
  uInt avail_in;
  uLong total_in;
  Bytef *next_out;
  uInt avail_out;
  uLong total_out;
  const char *msg;
  struct internal_state *state;
  alloc_func zalloc;
  free_func zfree;
  voidpf opaque;
  int data_type;
  uLong adler;
  uLong reserved;
} z_stream;
#define Z_OK 0
#define Z_STREAM_END 1
#define Z_FINISH 4
#define Z_DEFLATED 8
#define Z_DEFAULT_STRATEGY 0
#define ZLIB_VERSION "1.2.11"
#endif

#define CHUNK (1 << 20)
#define PREFIXES (1 << 24)
#define PREFIXED_FROM (1 << 20)
#define WINDOW 256
#define BLOCK 64
#define HASH_MUL 0x01000193u

static void die(const char *what) {
  fprintf(stderr, "delta-fast: %s%s%s\n", what, errno ? ": " : "", errno ? strerror(errno) : "");
  exit(1);
}

// (a file gone: unlink, as remove on Windows, where unlink is not C's)
static void drop_file(const char *path) {
#ifdef _WIN32
  remove(path);
#else
  unlink(path);
#endif
}

#ifdef DELTA_NO_ZLIB
static int no_zlib(void) {
  errno = 0;
  die("built without zlib (-DDELTA_NO_ZLIB): only --raw-out");
  return -1;
}
#define deflateInit2(s, level, method, bits, mem, strategy) ((void)(s), no_zlib())
#define inflateInit2(s, bits) ((void)(s), no_zlib())
#define deflateBound(s, n) ((void)(s), (size_t)(n))
#define deflateReset(s) ((void)(s), no_zlib())
#define deflate(s, f) ((void)(s), no_zlib())
#define deflateEnd(s) ((void)(s), no_zlib())
#define inflateReset(s) ((void)(s), no_zlib())
#define inflate(s, f) ((void)(s), no_zlib())
#define inflateEnd(s) ((void)(s), no_zlib())
#endif

#ifdef DELTA_DLOPEN_ZLIB
static struct {
  int (*deflateInit2_)(z_stream *, int, int, int, int, int, const char *, int);
  uLong (*deflateBound)(z_stream *, uLong);
  int (*deflateReset)(z_stream *);
  int (*deflate)(z_stream *, int);
  int (*deflateEnd)(z_stream *);
  int (*inflateInit2_)(z_stream *, int, const char *, int);
  int (*inflateReset)(z_stream *);
  int (*inflate)(z_stream *, int);
  int (*inflateEnd)(z_stream *);
} zf;

// (a function pointer from dlsym's void *, copied as POSIX has it: no cast between object and function pointers)
#define ZSYM(lib, name) do { \
    void *f_ = dlsym((lib), #name); \
    if (!f_) { errno = 0; die("libz symbol missing: " #name); } \
    memcpy(&zf.name, &f_, sizeof zf.name); \
  } while (0)

static void load_zlib(void) {
  static int loaded;
  if (loaded) return;
  static const char *const names[] = { "libz.so.1", "libz.so", "libz.1.dylib" };
  void *lib = NULL;
  for (size_t i = 0; !lib && i < sizeof names / sizeof names[0]; i++) lib = dlopen(names[i], RTLD_NOW);
  if (!lib) { errno = 0; die("libz not found (libz.so.1, libz.so, libz.1.dylib)"); }
  ZSYM(lib, deflateInit2_);
  ZSYM(lib, deflateBound);
  ZSYM(lib, deflateReset);
  ZSYM(lib, deflate);
  ZSYM(lib, deflateEnd);
  ZSYM(lib, inflateInit2_);
  ZSYM(lib, inflateReset);
  ZSYM(lib, inflate);
  ZSYM(lib, inflateEnd);
  loaded = 1;
}

#define deflateInit2(s, level, method, bits, mem, strategy) \
  (load_zlib(), zf.deflateInit2_((s), (level), (method), (bits), (mem), (strategy), ZLIB_VERSION, (int)sizeof(z_stream)))
#define inflateInit2(s, bits) (load_zlib(), zf.inflateInit2_((s), (bits), ZLIB_VERSION, (int)sizeof(z_stream)))
#define deflateBound(s, n) zf.deflateBound((s), (n))
#define deflateReset(s) zf.deflateReset(s)
#define deflate(s, f) zf.deflate((s), (f))
#define deflateEnd(s) zf.deflateEnd(s)
#define inflateReset(s) zf.inflateReset(s)
#define inflate(s, f) zf.inflate((s), (f))
#define inflateEnd(s) zf.inflateEnd(s)
#endif

static void *alloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) { errno = ENOMEM; die("out of memory"); }
  return p;
}

static void *zalloc(size_t n) {
  void *p = calloc(n ? n : 1, 1);
  if (!p) { errno = ENOMEM; die("out of memory"); }
  return p;
}

typedef struct { const uint8_t *p; size_t n; } Mapped;

#ifdef _WIN32
// The whole file read into memory (0: none), or unlink_path dropped and exit.
static Mapped read_whole(const char *path, const char *unlink_path) {
  Mapped m = { NULL, 0 };
  FILE *f = fopen(path, "rb");
  int saved = 0;
  if (!f) { saved = errno; goto fail; }
  if (_fseeki64(f, 0, SEEK_END) != 0) { saved = errno; goto fail; }
  long long n = _ftelli64(f);
  if (n < 0) { saved = errno; goto fail; }
  if (n > 0x7ffffffe) { saved = EFBIG; goto fail; }
  if (_fseeki64(f, 0, SEEK_SET) != 0) { saved = errno; goto fail; }
  uint8_t *p = alloc((size_t)n);
  if (fread(p, 1, (size_t)n, f) != (size_t)n) { saved = ferror(f) ? errno : EIO; free(p); goto fail; }
  fclose(f);
  m.p = p;
  m.n = (size_t)n;
  return m;
fail:
  if (f) fclose(f);
  if (unlink_path) drop_file(unlink_path);
  errno = saved;
  die(path);
  return m;
}

static Mapped map(const char *path) { return read_whole(path, NULL); }
#else
static Mapped map(const char *path) {
  Mapped m = { NULL, 0 };
  int fd = open(path, O_RDONLY);
  if (fd < 0) die(path);
  struct stat st;
  if (fstat(fd, &st) != 0) die(path);
  if (st.st_size > 0x7ffffffe) { errno = EFBIG; die(path); }
  m.n = (size_t)st.st_size;
  if (m.n > 0) {
    void *p = mmap(NULL, m.n, PROT_READ, MAP_PRIVATE, fd, 0);
    if (p == MAP_FAILED) die(path);
    m.p = p;
  } else {
    static const uint8_t none[1] = { 0 };
    m.p = none;
  }
  close(fd);
  return m;
}
#endif

// --- 32-bit suffix sort from https://github.com/y-256/libdivsufsort at 5f60d6f026c30fb4ac296f696b3c8b0eb71bd428 ---
// Keep the serial sort here so ensureNativeDelta can hash and compile one file.
// divsufsort_private.h, sssort.c, trsort.c and divsufsort.c use the default block size and share the log table.
/*
 * libdivsufsort
 * Copyright (c) 2003-2008 Yuta Mori All Rights Reserved.
 *
 * Permission is hereby granted, free of charge, to any person
 * obtaining a copy of this software and associated documentation
 * files (the "Software"), to deal in the Software without
 * restriction, including without limitation the rights to use,
 * copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following
 * conditions:
 *
 * The above copyright notice and this permission notice shall be
 * included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
 * OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
 * HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
 * WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
 * OTHER DEALINGS IN THE SOFTWARE.
 */

/*- Constants -*/
#define ALPHABET_SIZE (256)
/* for divsufsort.c */
#define BUCKET_A_SIZE (ALPHABET_SIZE)
#define BUCKET_B_SIZE (ALPHABET_SIZE * ALPHABET_SIZE)
/* for sssort.c */
#define SS_INSERTIONSORT_THRESHOLD (8)
#define SS_BLOCKSIZE (1024)
/* minstacksize = log(SS_BLOCKSIZE) / log(3) * 2 */
#define SS_MISORT_STACKSIZE (16)
#define SS_SMERGE_STACKSIZE (32)
/* for trsort.c */
#define TR_INSERTIONSORT_THRESHOLD (8)
#define TR_STACKSIZE (64)

/*- Macros -*/
#define SWAP(_a,_b) do { t = (_a); (_a) = (_b); (_b) = t; } while(0)
#define MIN(_a,_b) (((_a) < (_b)) ? (_a) : (_b))
#define STACK_PUSH(_a, _b, _c, _d)\
  do {\
    stack[ssize].a = (_a), stack[ssize].b = (_b),\
    stack[ssize].c = (_c), stack[ssize++].d = (_d);\
  } while(0)
#define STACK_PUSH5(_a, _b, _c, _d, _e)\
  do {\
    stack[ssize].a = (_a), stack[ssize].b = (_b),\
    stack[ssize].c = (_c), stack[ssize].d = (_d), stack[ssize++].e = (_e);\
  } while(0)
#define STACK_POP(_a, _b, _c, _d)\
  do {\
    if(ssize == 0) { return; }\
    (_a) = stack[--ssize].a, (_b) = stack[ssize].b,\
    (_c) = stack[ssize].c, (_d) = stack[ssize].d;\
  } while(0)
#define STACK_POP5(_a, _b, _c, _d, _e)\
  do {\
    if(ssize == 0) { return; }\
    (_a) = stack[--ssize].a, (_b) = stack[ssize].b,\
    (_c) = stack[ssize].c, (_d) = stack[ssize].d, (_e) = stack[ssize].e;\
  } while(0)
/* for divsufsort.c */
#define BUCKET_A(_c0) bucket_A[(_c0)]
#define BUCKET_B(_c0,_c1) (bucket_B[((_c1) << 8) | (_c0)])
#define BUCKET_BSTAR(_c0,_c1) (bucket_B[((_c0) << 8) | (_c1)])

/*- Private Functions -*/

static const int32_t dss_lg_table[256]= {
 -1,0,1,1,2,2,2,2,3,3,3,3,3,3,3,3,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,
  5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,
  6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,
  6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,
  7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,
  7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,
  7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,
  7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7
};

static inline
int32_t
ss_ilg(int32_t n) {
  return (n & 0xff00) ?
          8 + dss_lg_table[(n >> 8) & 0xff] :
          0 + dss_lg_table[(n >> 0) & 0xff];
}

static const int32_t sqq_table[256] = {
  0,  16,  22,  27,  32,  35,  39,  42,  45,  48,  50,  53,  55,  57,  59,  61,
 64,  65,  67,  69,  71,  73,  75,  76,  78,  80,  81,  83,  84,  86,  87,  89,
 90,  91,  93,  94,  96,  97,  98,  99, 101, 102, 103, 104, 106, 107, 108, 109,
110, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
128, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
143, 144, 144, 145, 146, 147, 148, 149, 150, 150, 151, 152, 153, 154, 155, 155,
156, 157, 158, 159, 160, 160, 161, 162, 163, 163, 164, 165, 166, 167, 167, 168,
169, 170, 170, 171, 172, 173, 173, 174, 175, 176, 176, 177, 178, 178, 179, 180,
181, 181, 182, 183, 183, 184, 185, 185, 186, 187, 187, 188, 189, 189, 190, 191,
192, 192, 193, 193, 194, 195, 195, 196, 197, 197, 198, 199, 199, 200, 201, 201,
202, 203, 203, 204, 204, 205, 206, 206, 207, 208, 208, 209, 209, 210, 211, 211,
212, 212, 213, 214, 214, 215, 215, 216, 217, 217, 218, 218, 219, 219, 220, 221,
221, 222, 222, 223, 224, 224, 225, 225, 226, 226, 227, 227, 228, 229, 229, 230,
230, 231, 231, 232, 232, 233, 234, 234, 235, 235, 236, 236, 237, 237, 238, 238,
239, 240, 240, 241, 241, 242, 242, 243, 243, 244, 244, 245, 245, 246, 246, 247,
247, 248, 248, 249, 249, 250, 250, 251, 251, 252, 252, 253, 253, 254, 254, 255
};

static inline
int32_t
ss_isqrt(int32_t x) {
  int32_t y, e;

  if(x >= (SS_BLOCKSIZE * SS_BLOCKSIZE)) { return SS_BLOCKSIZE; }
  e = (x & 0xffff0000) ?
        ((x & 0xff000000) ?
          24 + dss_lg_table[(x >> 24) & 0xff] :
          16 + dss_lg_table[(x >> 16) & 0xff]) :
        ((x & 0x0000ff00) ?
           8 + dss_lg_table[(x >>  8) & 0xff] :
           0 + dss_lg_table[(x >>  0) & 0xff]);

  if(e >= 16) {
    y = sqq_table[x >> ((e - 6) - (e & 1))] << ((e >> 1) - 7);
    if(e >= 24) { y = (y + 1 + x / y) >> 1; }
    y = (y + 1 + x / y) >> 1;
  } else if(e >= 8) {
    y = (sqq_table[x >> ((e - 6) - (e & 1))] >> (7 - (e >> 1))) + 1;
  } else {
    return sqq_table[x] >> 4;
  }

  return (x < (y * y)) ? y - 1 : y;
}

/*---------------------------------------------------------------------------*/

/* Compares two suffixes. */
static inline
int32_t
ss_compare(const uint8_t *T,
           const int32_t *p1, const int32_t *p2,
           int32_t depth) {
  const uint8_t *U1, *U2, *U1n, *U2n;

  for(U1 = T + depth + *p1,
      U2 = T + depth + *p2,
      U1n = T + *(p1 + 1) + 2,
      U2n = T + *(p2 + 1) + 2;
      (U1 < U1n) && (U2 < U2n) && (*U1 == *U2);
      ++U1, ++U2) {
  }

  return U1 < U1n ?
        (U2 < U2n ? *U1 - *U2 : 1) :
        (U2 < U2n ? -1 : 0);
}

/*---------------------------------------------------------------------------*/

/* Insertionsort for small size groups */
static
void
ss_insertionsort(const uint8_t *T, const int32_t *PA,
                 int32_t *first, int32_t *last, int32_t depth) {
  int32_t *i, *j;
  int32_t t;
  int32_t r;

  for(i = last - 2; first <= i; --i) {
    for(t = *i, j = i + 1; 0 < (r = ss_compare(T, PA + t, PA + *j, depth));) {
      do { *(j - 1) = *j; } while((++j < last) && (*j < 0));
      if(last <= j) { break; }
    }
    if(r == 0) { *j = ~*j; }
    *(j - 1) = t;
  }
}

/*---------------------------------------------------------------------------*/

static inline
void
ss_fixdown(const uint8_t *Td, const int32_t *PA,
           int32_t *SA, int32_t i, int32_t size) {
  int32_t j, k;
  int32_t v;
  int32_t c, d, e;

  for(v = SA[i], c = Td[PA[v]]; (j = 2 * i + 1) < size; SA[i] = SA[k], i = k) {
    d = Td[PA[SA[k = j++]]];
    if(d < (e = Td[PA[SA[j]]])) { k = j; d = e; }
    if(d <= c) { break; }
  }
  SA[i] = v;
}

/* Simple top-down heapsort. */
static
void
ss_heapsort(const uint8_t *Td, const int32_t *PA, int32_t *SA, int32_t size) {
  int32_t i, m;
  int32_t t;

  m = size;
  if((size % 2) == 0) {
    m--;
    if(Td[PA[SA[m / 2]]] < Td[PA[SA[m]]]) { SWAP(SA[m], SA[m / 2]); }
  }

  for(i = m / 2 - 1; 0 <= i; --i) { ss_fixdown(Td, PA, SA, i, m); }
  if((size % 2) == 0) { SWAP(SA[0], SA[m]); ss_fixdown(Td, PA, SA, 0, m); }
  for(i = m - 1; 0 < i; --i) {
    t = SA[0], SA[0] = SA[i];
    ss_fixdown(Td, PA, SA, 0, i);
    SA[i] = t;
  }
}

/*---------------------------------------------------------------------------*/

/* Returns the median of three elements. */
static inline
int32_t *
ss_median3(const uint8_t *Td, const int32_t *PA,
           int32_t *v1, int32_t *v2, int32_t *v3) {
  int32_t *t;
  if(Td[PA[*v1]] > Td[PA[*v2]]) { SWAP(v1, v2); }
  if(Td[PA[*v2]] > Td[PA[*v3]]) {
    if(Td[PA[*v1]] > Td[PA[*v3]]) { return v1; }
    else { return v3; }
  }
  return v2;
}

/* Returns the median of five elements. */
static inline
int32_t *
ss_median5(const uint8_t *Td, const int32_t *PA,
           int32_t *v1, int32_t *v2, int32_t *v3, int32_t *v4, int32_t *v5) {
  int32_t *t;
  if(Td[PA[*v2]] > Td[PA[*v3]]) { SWAP(v2, v3); }
  if(Td[PA[*v4]] > Td[PA[*v5]]) { SWAP(v4, v5); }
  if(Td[PA[*v2]] > Td[PA[*v4]]) { SWAP(v2, v4); SWAP(v3, v5); }
  if(Td[PA[*v1]] > Td[PA[*v3]]) { SWAP(v1, v3); }
  if(Td[PA[*v1]] > Td[PA[*v4]]) { SWAP(v1, v4); SWAP(v3, v5); }
  if(Td[PA[*v3]] > Td[PA[*v4]]) { return v4; }
  return v3;
}

/* Returns the pivot element. */
static inline
int32_t *
ss_pivot(const uint8_t *Td, const int32_t *PA, int32_t *first, int32_t *last) {
  int32_t *middle;
  int32_t t;

  t = last - first;
  middle = first + t / 2;

  if(t <= 512) {
    if(t <= 32) {
      return ss_median3(Td, PA, first, middle, last - 1);
    } else {
      t >>= 2;
      return ss_median5(Td, PA, first, first + t, middle, last - 1 - t, last - 1);
    }
  }
  t >>= 3;
  first  = ss_median3(Td, PA, first, first + t, first + (t << 1));
  middle = ss_median3(Td, PA, middle - t, middle, middle + t);
  last   = ss_median3(Td, PA, last - 1 - (t << 1), last - 1 - t, last - 1);
  return ss_median3(Td, PA, first, middle, last);
}

/*---------------------------------------------------------------------------*/

/* Binary partition for substrings. */
static inline
int32_t *
ss_partition(const int32_t *PA,
                    int32_t *first, int32_t *last, int32_t depth) {
  int32_t *a, *b;
  int32_t t;
  for(a = first - 1, b = last;;) {
    for(; (++a < b) && ((PA[*a] + depth) >= (PA[*a + 1] + 1));) { *a = ~*a; }
    for(; (a < --b) && ((PA[*b] + depth) <  (PA[*b + 1] + 1));) { }
    if(b <= a) { break; }
    t = ~*b;
    *b = *a;
    *a = t;
  }
  if(first < a) { *first = ~*first; }
  return a;
}

/* Multikey introsort for medium size groups. */
static
void
ss_mintrosort(const uint8_t *T, const int32_t *PA,
              int32_t *first, int32_t *last,
              int32_t depth) {
#define STACK_SIZE SS_MISORT_STACKSIZE
  struct { int32_t *a, *b, c; int32_t d; } stack[STACK_SIZE];
  const uint8_t *Td;
  int32_t *a, *b, *c, *d, *e, *f;
  int32_t s, t;
  int32_t ssize;
  int32_t limit;
  int32_t v, x = 0;

  for(ssize = 0, limit = ss_ilg(last - first);;) {

    if((last - first) <= SS_INSERTIONSORT_THRESHOLD) {
      if(1 < (last - first)) { ss_insertionsort(T, PA, first, last, depth); }
      STACK_POP(first, last, depth, limit);
      continue;
    }

    Td = T + depth;
    if(limit-- == 0) { ss_heapsort(Td, PA, first, last - first); }
    if(limit < 0) {
      for(a = first + 1, v = Td[PA[*first]]; a < last; ++a) {
        if((x = Td[PA[*a]]) != v) {
          if(1 < (a - first)) { break; }
          v = x;
          first = a;
        }
      }
      if(Td[PA[*first] - 1] < v) {
        first = ss_partition(PA, first, a, depth);
      }
      if((a - first) <= (last - a)) {
        if(1 < (a - first)) {
          STACK_PUSH(a, last, depth, -1);
          last = a, depth += 1, limit = ss_ilg(a - first);
        } else {
          first = a, limit = -1;
        }
      } else {
        if(1 < (last - a)) {
          STACK_PUSH(first, a, depth + 1, ss_ilg(a - first));
          first = a, limit = -1;
        } else {
          last = a, depth += 1, limit = ss_ilg(a - first);
        }
      }
      continue;
    }

    /* choose pivot */
    a = ss_pivot(Td, PA, first, last);
    v = Td[PA[*a]];
    SWAP(*first, *a);

    /* partition */
    for(b = first; (++b < last) && ((x = Td[PA[*b]]) == v);) { }
    if(((a = b) < last) && (x < v)) {
      for(; (++b < last) && ((x = Td[PA[*b]]) <= v);) {
        if(x == v) { SWAP(*b, *a); ++a; }
      }
    }
    for(c = last; (b < --c) && ((x = Td[PA[*c]]) == v);) { }
    if((b < (d = c)) && (x > v)) {
      for(; (b < --c) && ((x = Td[PA[*c]]) >= v);) {
        if(x == v) { SWAP(*c, *d); --d; }
      }
    }
    for(; b < c;) {
      SWAP(*b, *c);
      for(; (++b < c) && ((x = Td[PA[*b]]) <= v);) {
        if(x == v) { SWAP(*b, *a); ++a; }
      }
      for(; (b < --c) && ((x = Td[PA[*c]]) >= v);) {
        if(x == v) { SWAP(*c, *d); --d; }
      }
    }

    if(a <= d) {
      c = b - 1;

      if((s = a - first) > (t = b - a)) { s = t; }
      for(e = first, f = b - s; 0 < s; --s, ++e, ++f) { SWAP(*e, *f); }
      if((s = d - c) > (t = last - d - 1)) { s = t; }
      for(e = b, f = last - s; 0 < s; --s, ++e, ++f) { SWAP(*e, *f); }

      a = first + (b - a), c = last - (d - c);
      b = (v <= Td[PA[*a] - 1]) ? a : ss_partition(PA, a, c, depth);

      if((a - first) <= (last - c)) {
        if((last - c) <= (c - b)) {
          STACK_PUSH(b, c, depth + 1, ss_ilg(c - b));
          STACK_PUSH(c, last, depth, limit);
          last = a;
        } else if((a - first) <= (c - b)) {
          STACK_PUSH(c, last, depth, limit);
          STACK_PUSH(b, c, depth + 1, ss_ilg(c - b));
          last = a;
        } else {
          STACK_PUSH(c, last, depth, limit);
          STACK_PUSH(first, a, depth, limit);
          first = b, last = c, depth += 1, limit = ss_ilg(c - b);
        }
      } else {
        if((a - first) <= (c - b)) {
          STACK_PUSH(b, c, depth + 1, ss_ilg(c - b));
          STACK_PUSH(first, a, depth, limit);
          first = c;
        } else if((last - c) <= (c - b)) {
          STACK_PUSH(first, a, depth, limit);
          STACK_PUSH(b, c, depth + 1, ss_ilg(c - b));
          first = c;
        } else {
          STACK_PUSH(first, a, depth, limit);
          STACK_PUSH(c, last, depth, limit);
          first = b, last = c, depth += 1, limit = ss_ilg(c - b);
        }
      }
    } else {
      limit += 1;
      if(Td[PA[*first] - 1] < v) {
        first = ss_partition(PA, first, last, depth);
        limit = ss_ilg(last - first);
      }
      depth += 1;
    }
  }
#undef STACK_SIZE
}

/*---------------------------------------------------------------------------*/

static inline
void
ss_blockswap(int32_t *a, int32_t *b, int32_t n) {
  int32_t t;
  for(; 0 < n; --n, ++a, ++b) {
    t = *a, *a = *b, *b = t;
  }
}

static inline
void
ss_rotate(int32_t *first, int32_t *middle, int32_t *last) {
  int32_t *a, *b, t;
  int32_t l, r;
  l = middle - first, r = last - middle;
  for(; (0 < l) && (0 < r);) {
    if(l == r) { ss_blockswap(first, middle, l); break; }
    if(l < r) {
      a = last - 1, b = middle - 1;
      t = *a;
      do {
        *a-- = *b, *b-- = *a;
        if(b < first) {
          *a = t;
          last = a;
          if((r -= l + 1) <= l) { break; }
          a -= 1, b = middle - 1;
          t = *a;
        }
      } while(1);
    } else {
      a = first, b = middle;
      t = *a;
      do {
        *a++ = *b, *b++ = *a;
        if(last <= b) {
          *a = t;
          first = a + 1;
          if((l -= r + 1) <= r) { break; }
          a += 1, b = middle;
          t = *a;
        }
      } while(1);
    }
  }
}

/*---------------------------------------------------------------------------*/

static
void
ss_inplacemerge(const uint8_t *T, const int32_t *PA,
                int32_t *first, int32_t *middle, int32_t *last,
                int32_t depth) {
  const int32_t *p;
  int32_t *a, *b;
  int32_t len, half;
  int32_t q, r;
  int32_t x;

  for(;;) {
    if(*(last - 1) < 0) { x = 1; p = PA + ~*(last - 1); }
    else                { x = 0; p = PA +  *(last - 1); }
    for(a = first, len = middle - first, half = len >> 1, r = -1;
        0 < len;
        len = half, half >>= 1) {
      b = a + half;
      q = ss_compare(T, PA + ((0 <= *b) ? *b : ~*b), p, depth);
      if(q < 0) {
        a = b + 1;
        half -= (len & 1) ^ 1;
      } else {
        r = q;
      }
    }
    if(a < middle) {
      if(r == 0) { *a = ~*a; }
      ss_rotate(a, middle, last);
      last -= middle - a;
      middle = a;
      if(first == middle) { break; }
    }
    --last;
    if(x != 0) { while(*--last < 0) { } }
    if(middle == last) { break; }
  }
}

/*---------------------------------------------------------------------------*/

/* Merge-forward with internal buffer. */
static
void
ss_mergeforward(const uint8_t *T, const int32_t *PA,
                int32_t *first, int32_t *middle, int32_t *last,
                int32_t *buf, int32_t depth) {
  int32_t *a, *b, *c, *bufend;
  int32_t t;
  int32_t r;

  bufend = buf + (middle - first) - 1;
  ss_blockswap(buf, first, middle - first);

  for(t = *(a = first), b = buf, c = middle;;) {
    r = ss_compare(T, PA + *b, PA + *c, depth);
    if(r < 0) {
      do {
        *a++ = *b;
        if(bufend <= b) { *bufend = t; return; }
        *b++ = *a;
      } while(*b < 0);
    } else if(r > 0) {
      do {
        *a++ = *c, *c++ = *a;
        if(last <= c) {
          while(b < bufend) { *a++ = *b, *b++ = *a; }
          *a = *b, *b = t;
          return;
        }
      } while(*c < 0);
    } else {
      *c = ~*c;
      do {
        *a++ = *b;
        if(bufend <= b) { *bufend = t; return; }
        *b++ = *a;
      } while(*b < 0);

      do {
        *a++ = *c, *c++ = *a;
        if(last <= c) {
          while(b < bufend) { *a++ = *b, *b++ = *a; }
          *a = *b, *b = t;
          return;
        }
      } while(*c < 0);
    }
  }
}

/* Merge-backward with internal buffer. */
static
void
ss_mergebackward(const uint8_t *T, const int32_t *PA,
                 int32_t *first, int32_t *middle, int32_t *last,
                 int32_t *buf, int32_t depth) {
  const int32_t *p1, *p2;
  int32_t *a, *b, *c, *bufend;
  int32_t t;
  int32_t r;
  int32_t x;

  bufend = buf + (last - middle) - 1;
  ss_blockswap(buf, middle, last - middle);

  x = 0;
  if(*bufend < 0)       { p1 = PA + ~*bufend; x |= 1; }
  else                  { p1 = PA +  *bufend; }
  if(*(middle - 1) < 0) { p2 = PA + ~*(middle - 1); x |= 2; }
  else                  { p2 = PA +  *(middle - 1); }
  for(t = *(a = last - 1), b = bufend, c = middle - 1;;) {
    r = ss_compare(T, p1, p2, depth);
    if(0 < r) {
      if(x & 1) { do { *a-- = *b, *b-- = *a; } while(*b < 0); x ^= 1; }
      *a-- = *b;
      if(b <= buf) { *buf = t; break; }
      *b-- = *a;
      if(*b < 0) { p1 = PA + ~*b; x |= 1; }
      else       { p1 = PA +  *b; }
    } else if(r < 0) {
      if(x & 2) { do { *a-- = *c, *c-- = *a; } while(*c < 0); x ^= 2; }
      *a-- = *c, *c-- = *a;
      if(c < first) {
        while(buf < b) { *a-- = *b, *b-- = *a; }
        *a = *b, *b = t;
        break;
      }
      if(*c < 0) { p2 = PA + ~*c; x |= 2; }
      else       { p2 = PA +  *c; }
    } else {
      if(x & 1) { do { *a-- = *b, *b-- = *a; } while(*b < 0); x ^= 1; }
      *a-- = ~*b;
      if(b <= buf) { *buf = t; break; }
      *b-- = *a;
      if(x & 2) { do { *a-- = *c, *c-- = *a; } while(*c < 0); x ^= 2; }
      *a-- = *c, *c-- = *a;
      if(c < first) {
        while(buf < b) { *a-- = *b, *b-- = *a; }
        *a = *b, *b = t;
        break;
      }
      if(*b < 0) { p1 = PA + ~*b; x |= 1; }
      else       { p1 = PA +  *b; }
      if(*c < 0) { p2 = PA + ~*c; x |= 2; }
      else       { p2 = PA +  *c; }
    }
  }
}

/* D&C based merge. */
static
void
ss_swapmerge(const uint8_t *T, const int32_t *PA,
             int32_t *first, int32_t *middle, int32_t *last,
             int32_t *buf, int32_t bufsize, int32_t depth) {
#define STACK_SIZE SS_SMERGE_STACKSIZE
#define GETIDX(a) ((0 <= (a)) ? (a) : (~(a)))
#define MERGE_CHECK(a, b, c)\
  do {\
    if(((c) & 1) ||\
       (((c) & 2) && (ss_compare(T, PA + GETIDX(*((a) - 1)), PA + *(a), depth) == 0))) {\
      *(a) = ~*(a);\
    }\
    if(((c) & 4) && ((ss_compare(T, PA + GETIDX(*((b) - 1)), PA + *(b), depth) == 0))) {\
      *(b) = ~*(b);\
    }\
  } while(0)
  struct { int32_t *a, *b, *c; int32_t d; } stack[STACK_SIZE];
  int32_t *l, *r, *lm, *rm;
  int32_t m, len, half;
  int32_t ssize;
  int32_t check, next;

  for(check = 0, ssize = 0;;) {
    if((last - middle) <= bufsize) {
      if((first < middle) && (middle < last)) {
        ss_mergebackward(T, PA, first, middle, last, buf, depth);
      }
      MERGE_CHECK(first, last, check);
      STACK_POP(first, middle, last, check);
      continue;
    }

    if((middle - first) <= bufsize) {
      if(first < middle) {
        ss_mergeforward(T, PA, first, middle, last, buf, depth);
      }
      MERGE_CHECK(first, last, check);
      STACK_POP(first, middle, last, check);
      continue;
    }

    for(m = 0, len = MIN(middle - first, last - middle), half = len >> 1;
        0 < len;
        len = half, half >>= 1) {
      if(ss_compare(T, PA + GETIDX(*(middle + m + half)),
                       PA + GETIDX(*(middle - m - half - 1)), depth) < 0) {
        m += half + 1;
        half -= (len & 1) ^ 1;
      }
    }

    if(0 < m) {
      lm = middle - m, rm = middle + m;
      ss_blockswap(lm, middle, m);
      l = r = middle, next = 0;
      if(rm < last) {
        if(*rm < 0) {
          *rm = ~*rm;
          if(first < lm) { for(; *--l < 0;) { } next |= 4; }
          next |= 1;
        } else if(first < lm) {
          for(; *r < 0; ++r) { }
          next |= 2;
        }
      }

      if((l - first) <= (last - r)) {
        STACK_PUSH(r, rm, last, (next & 3) | (check & 4));
        middle = lm, last = l, check = (check & 3) | (next & 4);
      } else {
        if((next & 2) && (r == middle)) { next ^= 6; }
        STACK_PUSH(first, lm, l, (check & 3) | (next & 4));
        first = r, middle = rm, check = (next & 3) | (check & 4);
      }
    } else {
      if(ss_compare(T, PA + GETIDX(*(middle - 1)), PA + *middle, depth) == 0) {
        *middle = ~*middle;
      }
      MERGE_CHECK(first, last, check);
      STACK_POP(first, middle, last, check);
    }
  }
#undef STACK_SIZE
}

/*---------------------------------------------------------------------------*/

/*- Function -*/

/* Substring sort */
static void
sssort(const uint8_t *T, const int32_t *PA,
       int32_t *first, int32_t *last,
       int32_t *buf, int32_t bufsize,
       int32_t depth, int32_t n, int32_t lastsuffix) {
  int32_t *a;
  int32_t *b, *middle, *curbuf;
  int32_t j, k, curbufsize, limit;
  int32_t i;

  if(lastsuffix != 0) { ++first; }

  if((bufsize < SS_BLOCKSIZE) &&
      (bufsize < (last - first)) &&
      (bufsize < (limit = ss_isqrt(last - first)))) {
    if(SS_BLOCKSIZE < limit) { limit = SS_BLOCKSIZE; }
    buf = middle = last - limit, bufsize = limit;
  } else {
    middle = last, limit = 0;
  }
  for(a = first, i = 0; SS_BLOCKSIZE < (middle - a); a += SS_BLOCKSIZE, ++i) {
    ss_mintrosort(T, PA, a, a + SS_BLOCKSIZE, depth);
    curbufsize = last - (a + SS_BLOCKSIZE);
    curbuf = a + SS_BLOCKSIZE;
    if(curbufsize <= bufsize) { curbufsize = bufsize, curbuf = buf; }
    for(b = a, k = SS_BLOCKSIZE, j = i; j & 1; b -= k, k <<= 1, j >>= 1) {
      ss_swapmerge(T, PA, b - k, b, b + k, curbuf, curbufsize, depth);
    }
  }
  ss_mintrosort(T, PA, a, middle, depth);
  for(k = SS_BLOCKSIZE; i != 0; k <<= 1, i >>= 1) {
    if(i & 1) {
      ss_swapmerge(T, PA, a - k, a, middle, buf, bufsize, depth);
      a -= k;
    }
  }
  if(limit != 0) {
    ss_mintrosort(T, PA, middle, last, depth);
    ss_inplacemerge(T, PA, first, middle, last, depth);
  }

  if(lastsuffix != 0) {
    /* Insert last type B* suffix. */
    int32_t PAi[2]; PAi[0] = PA[*(first - 1)], PAi[1] = n - 2;
    for(a = first, i = *(first - 1);
        (a < last) && ((*a < 0) || (0 < ss_compare(T, &(PAi[0]), PA + *a, depth)));
        ++a) {
      *(a - 1) = *a;
    }
    *(a - 1) = i;
  }
}

static inline
int32_t
tr_ilg(int32_t n) {
  return (n & 0xffff0000) ?
          ((n & 0xff000000) ?
            24 + dss_lg_table[(n >> 24) & 0xff] :
            16 + dss_lg_table[(n >> 16) & 0xff]) :
          ((n & 0x0000ff00) ?
             8 + dss_lg_table[(n >>  8) & 0xff] :
             0 + dss_lg_table[(n >>  0) & 0xff]);
}

/*---------------------------------------------------------------------------*/

/* Simple insertionsort for small size groups. */
static
void
tr_insertionsort(const int32_t *ISAd, int32_t *first, int32_t *last) {
  int32_t *a, *b;
  int32_t t, r;

  for(a = first + 1; a < last; ++a) {
    for(t = *a, b = a - 1; 0 > (r = ISAd[t] - ISAd[*b]);) {
      do { *(b + 1) = *b; } while((first <= --b) && (*b < 0));
      if(b < first) { break; }
    }
    if(r == 0) { *b = ~*b; }
    *(b + 1) = t;
  }
}

/*---------------------------------------------------------------------------*/

static inline
void
tr_fixdown(const int32_t *ISAd, int32_t *SA, int32_t i, int32_t size) {
  int32_t j, k;
  int32_t v;
  int32_t c, d, e;

  for(v = SA[i], c = ISAd[v]; (j = 2 * i + 1) < size; SA[i] = SA[k], i = k) {
    d = ISAd[SA[k = j++]];
    if(d < (e = ISAd[SA[j]])) { k = j; d = e; }
    if(d <= c) { break; }
  }
  SA[i] = v;
}

/* Simple top-down heapsort. */
static
void
tr_heapsort(const int32_t *ISAd, int32_t *SA, int32_t size) {
  int32_t i, m;
  int32_t t;

  m = size;
  if((size % 2) == 0) {
    m--;
    if(ISAd[SA[m / 2]] < ISAd[SA[m]]) { SWAP(SA[m], SA[m / 2]); }
  }

  for(i = m / 2 - 1; 0 <= i; --i) { tr_fixdown(ISAd, SA, i, m); }
  if((size % 2) == 0) { SWAP(SA[0], SA[m]); tr_fixdown(ISAd, SA, 0, m); }
  for(i = m - 1; 0 < i; --i) {
    t = SA[0], SA[0] = SA[i];
    tr_fixdown(ISAd, SA, 0, i);
    SA[i] = t;
  }
}

/*---------------------------------------------------------------------------*/

/* Returns the median of three elements. */
static inline
int32_t *
tr_median3(const int32_t *ISAd, int32_t *v1, int32_t *v2, int32_t *v3) {
  int32_t *t;
  if(ISAd[*v1] > ISAd[*v2]) { SWAP(v1, v2); }
  if(ISAd[*v2] > ISAd[*v3]) {
    if(ISAd[*v1] > ISAd[*v3]) { return v1; }
    else { return v3; }
  }
  return v2;
}

/* Returns the median of five elements. */
static inline
int32_t *
tr_median5(const int32_t *ISAd,
           int32_t *v1, int32_t *v2, int32_t *v3, int32_t *v4, int32_t *v5) {
  int32_t *t;
  if(ISAd[*v2] > ISAd[*v3]) { SWAP(v2, v3); }
  if(ISAd[*v4] > ISAd[*v5]) { SWAP(v4, v5); }
  if(ISAd[*v2] > ISAd[*v4]) { SWAP(v2, v4); SWAP(v3, v5); }
  if(ISAd[*v1] > ISAd[*v3]) { SWAP(v1, v3); }
  if(ISAd[*v1] > ISAd[*v4]) { SWAP(v1, v4); SWAP(v3, v5); }
  if(ISAd[*v3] > ISAd[*v4]) { return v4; }
  return v3;
}

/* Returns the pivot element. */
static inline
int32_t *
tr_pivot(const int32_t *ISAd, int32_t *first, int32_t *last) {
  int32_t *middle;
  int32_t t;

  t = last - first;
  middle = first + t / 2;

  if(t <= 512) {
    if(t <= 32) {
      return tr_median3(ISAd, first, middle, last - 1);
    } else {
      t >>= 2;
      return tr_median5(ISAd, first, first + t, middle, last - 1 - t, last - 1);
    }
  }
  t >>= 3;
  first  = tr_median3(ISAd, first, first + t, first + (t << 1));
  middle = tr_median3(ISAd, middle - t, middle, middle + t);
  last   = tr_median3(ISAd, last - 1 - (t << 1), last - 1 - t, last - 1);
  return tr_median3(ISAd, first, middle, last);
}

/*---------------------------------------------------------------------------*/

typedef struct _trbudget_t trbudget_t;
struct _trbudget_t {
  int32_t chance;
  int32_t remain;
  int32_t incval;
  int32_t count;
};

static inline
void
trbudget_init(trbudget_t *budget, int32_t chance, int32_t incval) {
  budget->chance = chance;
  budget->remain = budget->incval = incval;
}

static inline
int32_t
trbudget_check(trbudget_t *budget, int32_t size) {
  if(size <= budget->remain) { budget->remain -= size; return 1; }
  if(budget->chance == 0) { budget->count += size; return 0; }
  budget->remain += budget->incval - size;
  budget->chance -= 1;
  return 1;
}

/*---------------------------------------------------------------------------*/

static inline
void
tr_partition(const int32_t *ISAd,
             int32_t *first, int32_t *middle, int32_t *last,
             int32_t **pa, int32_t **pb, int32_t v) {
  int32_t *a, *b, *c, *d, *e, *f;
  int32_t t, s;
  int32_t x = 0;

  for(b = middle - 1; (++b < last) && ((x = ISAd[*b]) == v);) { }
  if(((a = b) < last) && (x < v)) {
    for(; (++b < last) && ((x = ISAd[*b]) <= v);) {
      if(x == v) { SWAP(*b, *a); ++a; }
    }
  }
  for(c = last; (b < --c) && ((x = ISAd[*c]) == v);) { }
  if((b < (d = c)) && (x > v)) {
    for(; (b < --c) && ((x = ISAd[*c]) >= v);) {
      if(x == v) { SWAP(*c, *d); --d; }
    }
  }
  for(; b < c;) {
    SWAP(*b, *c);
    for(; (++b < c) && ((x = ISAd[*b]) <= v);) {
      if(x == v) { SWAP(*b, *a); ++a; }
    }
    for(; (b < --c) && ((x = ISAd[*c]) >= v);) {
      if(x == v) { SWAP(*c, *d); --d; }
    }
  }

  if(a <= d) {
    c = b - 1;
    if((s = a - first) > (t = b - a)) { s = t; }
    for(e = first, f = b - s; 0 < s; --s, ++e, ++f) { SWAP(*e, *f); }
    if((s = d - c) > (t = last - d - 1)) { s = t; }
    for(e = b, f = last - s; 0 < s; --s, ++e, ++f) { SWAP(*e, *f); }
    first += (b - a), last -= (d - c);
  }
  *pa = first, *pb = last;
}

static
void
tr_copy(int32_t *ISA, const int32_t *SA,
        int32_t *first, int32_t *a, int32_t *b, int32_t *last,
        int32_t depth) {
  /* sort suffixes of middle partition
     by using sorted order of suffixes of left and right partition. */
  int32_t *c, *d, *e;
  int32_t s, v;

  v = b - SA - 1;
  for(c = first, d = a - 1; c <= d; ++c) {
    if((0 <= (s = *c - depth)) && (ISA[s] == v)) {
      *++d = s;
      ISA[s] = d - SA;
    }
  }
  for(c = last - 1, e = d + 1, d = b; e < d; --c) {
    if((0 <= (s = *c - depth)) && (ISA[s] == v)) {
      *--d = s;
      ISA[s] = d - SA;
    }
  }
}

static
void
tr_partialcopy(int32_t *ISA, const int32_t *SA,
               int32_t *first, int32_t *a, int32_t *b, int32_t *last,
               int32_t depth) {
  int32_t *c, *d, *e;
  int32_t s, v;
  int32_t rank, lastrank, newrank = -1;

  v = b - SA - 1;
  lastrank = -1;
  for(c = first, d = a - 1; c <= d; ++c) {
    if((0 <= (s = *c - depth)) && (ISA[s] == v)) {
      *++d = s;
      rank = ISA[s + depth];
      if(lastrank != rank) { lastrank = rank; newrank = d - SA; }
      ISA[s] = newrank;
    }
  }

  lastrank = -1;
  for(e = d; first <= e; --e) {
    rank = ISA[*e];
    if(lastrank != rank) { lastrank = rank; newrank = e - SA; }
    if(newrank != rank) { ISA[*e] = newrank; }
  }

  lastrank = -1;
  for(c = last - 1, e = d + 1, d = b; e < d; --c) {
    if((0 <= (s = *c - depth)) && (ISA[s] == v)) {
      *--d = s;
      rank = ISA[s + depth];
      if(lastrank != rank) { lastrank = rank; newrank = d - SA; }
      ISA[s] = newrank;
    }
  }
}

static
void
tr_introsort(int32_t *ISA, const int32_t *ISAd,
             int32_t *SA, int32_t *first, int32_t *last,
             trbudget_t *budget) {
#define STACK_SIZE TR_STACKSIZE
  struct { const int32_t *a; int32_t *b, *c; int32_t d, e; }stack[STACK_SIZE];
  int32_t *a, *b, *c;
  int32_t t;
  int32_t v, x = 0;
  int32_t incr = ISAd - ISA;
  int32_t limit, next;
  int32_t ssize, trlink = -1;

  for(ssize = 0, limit = tr_ilg(last - first);;) {

    if(limit < 0) {
      if(limit == -1) {
        /* tandem repeat partition */
        tr_partition(ISAd - incr, first, first, last, &a, &b, last - SA - 1);

        /* update ranks */
        if(a < last) {
          for(c = first, v = a - SA - 1; c < a; ++c) { ISA[*c] = v; }
        }
        if(b < last) {
          for(c = a, v = b - SA - 1; c < b; ++c) { ISA[*c] = v; }
        }

        /* push */
        if(1 < (b - a)) {
          STACK_PUSH5(NULL, a, b, 0, 0);
          STACK_PUSH5(ISAd - incr, first, last, -2, trlink);
          trlink = ssize - 2;
        }
        if((a - first) <= (last - b)) {
          if(1 < (a - first)) {
            STACK_PUSH5(ISAd, b, last, tr_ilg(last - b), trlink);
            last = a, limit = tr_ilg(a - first);
          } else if(1 < (last - b)) {
            first = b, limit = tr_ilg(last - b);
          } else {
            STACK_POP5(ISAd, first, last, limit, trlink);
          }
        } else {
          if(1 < (last - b)) {
            STACK_PUSH5(ISAd, first, a, tr_ilg(a - first), trlink);
            first = b, limit = tr_ilg(last - b);
          } else if(1 < (a - first)) {
            last = a, limit = tr_ilg(a - first);
          } else {
            STACK_POP5(ISAd, first, last, limit, trlink);
          }
        }
      } else if(limit == -2) {
        /* tandem repeat copy */
        a = stack[--ssize].b, b = stack[ssize].c;
        if(stack[ssize].d == 0) {
          tr_copy(ISA, SA, first, a, b, last, ISAd - ISA);
        } else {
          if(0 <= trlink) { stack[trlink].d = -1; }
          tr_partialcopy(ISA, SA, first, a, b, last, ISAd - ISA);
        }
        STACK_POP5(ISAd, first, last, limit, trlink);
      } else {
        /* sorted partition */
        if(0 <= *first) {
          a = first;
          do { ISA[*a] = a - SA; } while((++a < last) && (0 <= *a));
          first = a;
        }
        if(first < last) {
          a = first; do { *a = ~*a; } while(*++a < 0);
          next = (ISA[*a] != ISAd[*a]) ? tr_ilg(a - first + 1) : -1;
          if(++a < last) { for(b = first, v = a - SA - 1; b < a; ++b) { ISA[*b] = v; } }

          /* push */
          if(trbudget_check(budget, a - first)) {
            if((a - first) <= (last - a)) {
              STACK_PUSH5(ISAd, a, last, -3, trlink);
              ISAd += incr, last = a, limit = next;
            } else {
              if(1 < (last - a)) {
                STACK_PUSH5(ISAd + incr, first, a, next, trlink);
                first = a, limit = -3;
              } else {
                ISAd += incr, last = a, limit = next;
              }
            }
          } else {
            if(0 <= trlink) { stack[trlink].d = -1; }
            if(1 < (last - a)) {
              first = a, limit = -3;
            } else {
              STACK_POP5(ISAd, first, last, limit, trlink);
            }
          }
        } else {
          STACK_POP5(ISAd, first, last, limit, trlink);
        }
      }
      continue;
    }

    if((last - first) <= TR_INSERTIONSORT_THRESHOLD) {
      tr_insertionsort(ISAd, first, last);
      limit = -3;
      continue;
    }

    if(limit-- == 0) {
      tr_heapsort(ISAd, first, last - first);
      for(a = last - 1; first < a; a = b) {
        for(x = ISAd[*a], b = a - 1; (first <= b) && (ISAd[*b] == x); --b) { *b = ~*b; }
      }
      limit = -3;
      continue;
    }

    /* choose pivot */
    a = tr_pivot(ISAd, first, last);
    SWAP(*first, *a);
    v = ISAd[*first];

    /* partition */
    tr_partition(ISAd, first, first + 1, last, &a, &b, v);
    if((last - first) != (b - a)) {
      next = (ISA[*a] != v) ? tr_ilg(b - a) : -1;

      /* update ranks */
      for(c = first, v = a - SA - 1; c < a; ++c) { ISA[*c] = v; }
      if(b < last) { for(c = a, v = b - SA - 1; c < b; ++c) { ISA[*c] = v; } }

      /* push */
      if((1 < (b - a)) && (trbudget_check(budget, b - a))) {
        if((a - first) <= (last - b)) {
          if((last - b) <= (b - a)) {
            if(1 < (a - first)) {
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              STACK_PUSH5(ISAd, b, last, limit, trlink);
              last = a;
            } else if(1 < (last - b)) {
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              first = b;
            } else {
              ISAd += incr, first = a, last = b, limit = next;
            }
          } else if((a - first) <= (b - a)) {
            if(1 < (a - first)) {
              STACK_PUSH5(ISAd, b, last, limit, trlink);
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              last = a;
            } else {
              STACK_PUSH5(ISAd, b, last, limit, trlink);
              ISAd += incr, first = a, last = b, limit = next;
            }
          } else {
            STACK_PUSH5(ISAd, b, last, limit, trlink);
            STACK_PUSH5(ISAd, first, a, limit, trlink);
            ISAd += incr, first = a, last = b, limit = next;
          }
        } else {
          if((a - first) <= (b - a)) {
            if(1 < (last - b)) {
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              STACK_PUSH5(ISAd, first, a, limit, trlink);
              first = b;
            } else if(1 < (a - first)) {
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              last = a;
            } else {
              ISAd += incr, first = a, last = b, limit = next;
            }
          } else if((last - b) <= (b - a)) {
            if(1 < (last - b)) {
              STACK_PUSH5(ISAd, first, a, limit, trlink);
              STACK_PUSH5(ISAd + incr, a, b, next, trlink);
              first = b;
            } else {
              STACK_PUSH5(ISAd, first, a, limit, trlink);
              ISAd += incr, first = a, last = b, limit = next;
            }
          } else {
            STACK_PUSH5(ISAd, first, a, limit, trlink);
            STACK_PUSH5(ISAd, b, last, limit, trlink);
            ISAd += incr, first = a, last = b, limit = next;
          }
        }
      } else {
        if((1 < (b - a)) && (0 <= trlink)) { stack[trlink].d = -1; }
        if((a - first) <= (last - b)) {
          if(1 < (a - first)) {
            STACK_PUSH5(ISAd, b, last, limit, trlink);
            last = a;
          } else if(1 < (last - b)) {
            first = b;
          } else {
            STACK_POP5(ISAd, first, last, limit, trlink);
          }
        } else {
          if(1 < (last - b)) {
            STACK_PUSH5(ISAd, first, a, limit, trlink);
            first = b;
          } else if(1 < (a - first)) {
            last = a;
          } else {
            STACK_POP5(ISAd, first, last, limit, trlink);
          }
        }
      }
    } else {
      if(trbudget_check(budget, last - first)) {
        limit = tr_ilg(last - first), ISAd += incr;
      } else {
        if(0 <= trlink) { stack[trlink].d = -1; }
        STACK_POP5(ISAd, first, last, limit, trlink);
      }
    }
  }
#undef STACK_SIZE
}

/*---------------------------------------------------------------------------*/

/*- Function -*/

/* Tandem repeat sort */
static void
trsort(int32_t *ISA, int32_t *SA, int32_t n, int32_t depth) {
  int32_t *ISAd;
  int32_t *first, *last;
  trbudget_t budget;
  int32_t t, skip, unsorted;

  trbudget_init(&budget, tr_ilg(n) * 2 / 3, n);
/*  trbudget_init(&budget, tr_ilg(n) * 3 / 4, n); */
  for(ISAd = ISA + depth; -n < *SA; ISAd += ISAd - ISA) {
    first = SA;
    skip = 0;
    unsorted = 0;
    do {
      if((t = *first) < 0) { first -= t; skip += t; }
      else {
        if(skip != 0) { *(first + skip) = skip; skip = 0; }
        last = SA + ISA[t] + 1;
        if(1 < (last - first)) {
          budget.count = 0;
          tr_introsort(ISA, ISAd, SA, first, last, &budget);
          if(budget.count != 0) { unsorted += budget.count; }
          else { skip = first - last; }
        } else if((last - first) == 1) {
          skip = -1;
        }
        first = last;
      }
    } while(first < (SA + n));
    if(skip != 0) { *(first + skip) = skip; }
    if(unsorted == 0) { break; }
  }
}

/*- Private Functions -*/

/* Sorts suffixes of type B*. */
static
int32_t
sort_typeBstar(const uint8_t *T, int32_t *SA,
               int32_t *bucket_A, int32_t *bucket_B,
               int32_t n) {
  int32_t *PAb, *ISAb, *buf;
  int32_t i, j, k, t, m, bufsize;
  int32_t c0, c1;

  /* Initialize bucket arrays. */
  for(i = 0; i < BUCKET_A_SIZE; ++i) { bucket_A[i] = 0; }
  for(i = 0; i < BUCKET_B_SIZE; ++i) { bucket_B[i] = 0; }

  /* Count the number of occurrences of the first one or two characters of each
     type A, B and B* suffix. Moreover, store the beginning position of all
     type B* suffixes into the array SA. */
  for(i = n - 1, m = n, c0 = T[n - 1]; 0 <= i;) {
    /* type A suffix. */
    do { ++BUCKET_A(c1 = c0); } while((0 <= --i) && ((c0 = T[i]) >= c1));
    if(0 <= i) {
      /* type B* suffix. */
      ++BUCKET_BSTAR(c0, c1);
      SA[--m] = i;
      /* type B suffix. */
      for(--i, c1 = c0; (0 <= i) && ((c0 = T[i]) <= c1); --i, c1 = c0) {
        ++BUCKET_B(c0, c1);
      }
    }
  }
  m = n - m;
/*
note:
  A type B* suffix is lexicographically smaller than a type B suffix that
  begins with the same first two characters.
*/

  /* Calculate the index of start/end point of each bucket. */
  for(c0 = 0, i = 0, j = 0; c0 < ALPHABET_SIZE; ++c0) {
    t = i + BUCKET_A(c0);
    BUCKET_A(c0) = i + j; /* start point */
    i = t + BUCKET_B(c0, c0);
    for(c1 = c0 + 1; c1 < ALPHABET_SIZE; ++c1) {
      j += BUCKET_BSTAR(c0, c1);
      BUCKET_BSTAR(c0, c1) = j; /* end point */
      i += BUCKET_B(c0, c1);
    }
  }

  if(0 < m) {
    /* Sort the type B* suffixes by their first two characters. */
    PAb = SA + n - m; ISAb = SA + m;
    for(i = m - 2; 0 <= i; --i) {
      t = PAb[i], c0 = T[t], c1 = T[t + 1];
      SA[--BUCKET_BSTAR(c0, c1)] = i;
    }
    t = PAb[m - 1], c0 = T[t], c1 = T[t + 1];
    SA[--BUCKET_BSTAR(c0, c1)] = m - 1;

    /* Sort the type B* substrings using sssort. */
    buf = SA + m, bufsize = n - (2 * m);
    for(c0 = ALPHABET_SIZE - 2, j = m; 0 < j; --c0) {
      for(c1 = ALPHABET_SIZE - 1; c0 < c1; j = i, --c1) {
        i = BUCKET_BSTAR(c0, c1);
        if(1 < (j - i)) {
          sssort(T, PAb, SA + i, SA + j,
                 buf, bufsize, 2, n, *(SA + i) == (m - 1));
        }
      }
    }

    /* Compute ranks of type B* substrings. */
    for(i = m - 1; 0 <= i; --i) {
      if(0 <= SA[i]) {
        j = i;
        do { ISAb[SA[i]] = i; } while((0 <= --i) && (0 <= SA[i]));
        SA[i + 1] = i - j;
        if(i <= 0) { break; }
      }
      j = i;
      do { ISAb[SA[i] = ~SA[i]] = j; } while(SA[--i] < 0);
      ISAb[SA[i]] = j;
    }

    /* Construct the inverse suffix array of type B* suffixes using trsort. */
    trsort(ISAb, SA, m, 1);

    /* Set the sorted order of tyoe B* suffixes. */
    for(i = n - 1, j = m, c0 = T[n - 1]; 0 <= i;) {
      for(--i, c1 = c0; (0 <= i) && ((c0 = T[i]) >= c1); --i, c1 = c0) { }
      if(0 <= i) {
        t = i;
        for(--i, c1 = c0; (0 <= i) && ((c0 = T[i]) <= c1); --i, c1 = c0) { }
        SA[ISAb[--j]] = ((t == 0) || (1 < (t - i))) ? t : ~t;
      }
    }

    /* Calculate the index of start/end point of each bucket. */
    BUCKET_B(ALPHABET_SIZE - 1, ALPHABET_SIZE - 1) = n; /* end point */
    for(c0 = ALPHABET_SIZE - 2, k = m - 1; 0 <= c0; --c0) {
      i = BUCKET_A(c0 + 1) - 1;
      for(c1 = ALPHABET_SIZE - 1; c0 < c1; --c1) {
        t = i - BUCKET_B(c0, c1);
        BUCKET_B(c0, c1) = i; /* end point */

        /* Move all type B* suffixes to the correct position. */
        for(i = t, j = BUCKET_BSTAR(c0, c1);
            j <= k;
            --i, --k) { SA[i] = SA[k]; }
      }
      BUCKET_BSTAR(c0, c0 + 1) = i - BUCKET_B(c0, c0) + 1; /* start point */
      BUCKET_B(c0, c0) = i; /* end point */
    }
  }

  return m;
}

/* Constructs the suffix array by using the sorted order of type B* suffixes. */
static
void
construct_SA(const uint8_t *T, int32_t *SA,
             int32_t *bucket_A, int32_t *bucket_B,
             int32_t n, int32_t m) {
  int32_t *i, *j, *k;
  int32_t s;
  int32_t c0, c1, c2;

  if(0 < m) {
    /* Construct the sorted order of type B suffixes by using
       the sorted order of type B* suffixes. */
    for(c1 = ALPHABET_SIZE - 2; 0 <= c1; --c1) {
      /* Scan the suffix array from right to left. */
      for(i = SA + BUCKET_BSTAR(c1, c1 + 1),
          j = SA + BUCKET_A(c1 + 1) - 1, k = NULL, c2 = -1;
          i <= j;
          --j) {
        if(0 < (s = *j)) {
          *j = ~s;
          c0 = T[--s];
          if((0 < s) && (T[s - 1] > c0)) { s = ~s; }
          if(c0 != c2) {
            if(0 <= c2) { BUCKET_B(c2, c1) = k - SA; }
            k = SA + BUCKET_B(c2 = c0, c1);
          }
          *k-- = s;
        } else {
          *j = ~s;
        }
      }
    }
  }

  /* Construct the suffix array by using
     the sorted order of type B suffixes. */
  k = SA + BUCKET_A(c2 = T[n - 1]);
  *k++ = (T[n - 2] < c2) ? ~(n - 1) : (n - 1);
  /* Scan the suffix array from left to right. */
  for(i = SA, j = SA + n; i < j; ++i) {
    if(0 < (s = *i)) {
      c0 = T[--s];
      if((s == 0) || (T[s - 1] < c0)) { s = ~s; }
      if(c0 != c2) {
        BUCKET_A(c2) = k - SA;
        k = SA + BUCKET_A(c2 = c0);
      }
      *k++ = s;
    } else {
      *i = ~s;
    }
  }
}

static int32_t
divsufsort(const uint8_t *T, int32_t *SA, int32_t n) {
  int32_t *bucket_A, *bucket_B;
  int32_t m;
  int32_t err = 0;

  bucket_A = (int32_t *)malloc(BUCKET_A_SIZE * sizeof(int32_t));
  bucket_B = (int32_t *)malloc(BUCKET_B_SIZE * sizeof(int32_t));

  /* Suffixsort. */
  if((bucket_A != NULL) && (bucket_B != NULL)) {
    m = sort_typeBstar(T, SA, bucket_A, bucket_B, n);
    construct_SA(T, SA, bucket_A, bucket_B, n, m);
  } else {
    err = -2;
  }

  free(bucket_B);
  free(bucket_A);

  return err;
}

#undef ALPHABET_SIZE
#undef BUCKET_A
#undef BUCKET_A_SIZE
#undef BUCKET_B
#undef BUCKET_BSTAR
#undef BUCKET_B_SIZE
#undef GETIDX
#undef MERGE_CHECK
#undef MIN
#undef SS_BLOCKSIZE
#undef SS_INSERTIONSORT_THRESHOLD
#undef SS_MISORT_STACKSIZE
#undef SS_SMERGE_STACKSIZE
#undef STACK_POP
#undef STACK_POP5
#undef STACK_PUSH
#undef STACK_PUSH5
#undef SWAP
#undef TR_INSERTIONSORT_THRESHOLD
#undef TR_STACKSIZE

static void build_suffix_array(const uint8_t *s, int32_t n, int32_t *sa) {
  if (n <= 0) return;
  if (n == 1) { sa[0] = 0; return; }
  if (n == 2) {
    sa[0] = s[0] < s[1] ? 0 : 1;
    sa[1] = 1 - sa[0];
    return;
  }
  if (divsufsort(s, sa, n) != 0) die("divsufsort");
}

// --- the 3-byte buckets (delta.ts's prefixStarts) ---

static int32_t *prefix_starts(const uint8_t *sorted, int32_t m) {
  int32_t *starts = zalloc(((size_t)PREFIXES + 1) * 4);
  for (int32_t r = 0; r + 2 < m; r++) starts[((sorted[r] << 16) | (sorted[r + 1] << 8) | sorted[r + 2]) + 1]++;
  if (m >= 2) starts[((sorted[m - 2] << 16) | (sorted[m - 1] << 8)) + 1]++;
  if (m >= 1) starts[(sorted[m - 1] << 16) + 1]++;
  starts[0] = 1;
  for (int32_t p = 1; p <= PREFIXES; p++) starts[p] += starts[p - 1];
  return starts;
}

// --- the runs, and what of the old blob is outside them (delta.ts's outside) ---

typedef struct { int64_t made, old, len; } Run;
typedef struct { int64_t start, end; } Span;

typedef struct { Run *data; int64_t len, cap; } RunVec;

static void runs_push(RunVec *v, Run r) {
  if (v->len == v->cap) {
    v->cap = v->cap ? v->cap * 2 : 64;
    Run *p = realloc(v->data, (size_t)v->cap * sizeof(Run));
    if (!p) { errno = ENOMEM; die("out of memory"); }
    v->data = p;
  }
  v->data[v->len++] = r;
}

static uint32_t roll_hash(const uint8_t *b, int len) {
  uint32_t h = 0;
  for (int i = 0; i < len; i++) h = h * HASH_MUL + b[i];
  return h;
}

static uint32_t hash_pow(int len) {
  uint32_t top = 1;
  for (int i = 0; i < len; i++) top *= HASH_MUL;
  return top;
}

static int is_flat(const uint8_t *b, int len) {
  uint8_t first = b[0];
  for (int i = 1; i < len; i++) if (b[i] != first) return 0;
  return 1;
}

static size_t next_pow2(size_t n) {
  size_t c = 16;
  while (c < n) c <<= 1;
  return c;
}

// --- wholeFiles and sameBlocks in C (delta.ts's wholeFiles, sameBlocks) ---

typedef struct { uint32_t at, len, hash; } FileEntry;
typedef struct { uint32_t hash, start, count; } WholeSlot;

static int by_hash_len_at(const void *a, const void *b) {
  const FileEntry *x = a, *y = b;
  if (x->hash != y->hash) return x->hash < y->hash ? -1 : 1;
  if (x->len != y->len) return x->len > y->len ? -1 : 1;
  if (x->at != y->at) return x->at < y->at ? -1 : 1;
  return 0;
}

static RunVec find_whole_files(const uint8_t *old, int64_t oldsize, const uint8_t *made, int64_t newsize, const uint8_t *files_buf, size_t files_bytes) {
  RunVec out = { NULL, 0, 0 };
  if (files_bytes % 8 != 0) { errno = 0; die("the files list is not 8-byte records"); }
  int64_t nfiles = (int64_t)(files_bytes / 8);
  if (nfiles == 0 || newsize < WINDOW) {
    for (int64_t i = 0; i < nfiles; i++) {
      const uint8_t *b = files_buf + i * 8;
      uint32_t at = (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
      uint32_t len = (uint32_t)b[4] | (uint32_t)b[5] << 8 | (uint32_t)b[6] << 16 | (uint32_t)b[7] << 24;
      if ((int64_t)at + (int64_t)len > oldsize) { errno = 0; die("a file range goes past the old blob"); }
    }
    return out;
  }
  uint32_t *bits = zalloc((size_t)(1u << 17) * sizeof(uint32_t));
  FileEntry *entries = alloc((size_t)nfiles * sizeof(FileEntry));
  size_t valid = 0;
  for (int64_t i = 0; i < nfiles; i++) {
    const uint8_t *b = files_buf + i * 8;
    uint32_t at = (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
    uint32_t len = (uint32_t)b[4] | (uint32_t)b[5] << 8 | (uint32_t)b[6] << 16 | (uint32_t)b[7] << 24;
    if ((int64_t)at + (int64_t)len > oldsize) { errno = 0; die("a file range goes past the old blob"); }
    if (len < WINDOW || is_flat(old + at, WINDOW)) continue;
    uint32_t h = roll_hash(old + at, WINDOW);
    bits[h >> 15] |= 1u << ((h >> 10) & 31);
    entries[valid++] = (FileEntry){ at, len, h };
  }
  if (valid == 0) { free(bits); free(entries); return out; }
  qsort(entries, valid, sizeof(FileEntry), by_hash_len_at);
  size_t cap = next_pow2(valid * 2);
  uint32_t mask = (uint32_t)(cap - 1);
  WholeSlot *table = zalloc(cap * sizeof(WholeSlot));
  for (size_t i = 0; i < valid; ) {
    uint32_t h = entries[i].hash;
    size_t start = i;
    while (i < valid && entries[i].hash == h) i++;
    uint32_t idx = (h ^ (h >> 16)) & mask;
    while (table[idx].count != 0) idx = (idx + 1) & mask;
    table[idx] = (WholeSlot){ h, (uint32_t)start, (uint32_t)(i - start) };
  }
  uint32_t top = hash_pow(WINDOW);
  int64_t p = 0;
  uint32_t h = roll_hash(made, WINDOW);
  for (;;) {
    const FileEntry *found = NULL;
    if (bits[h >> 15] & (1u << ((h >> 10) & 31))) {
      uint32_t idx = (h ^ (h >> 16)) & mask;
      while (table[idx].count != 0) {
        if (table[idx].hash == h) {
          uint32_t start = table[idx].start, end = start + table[idx].count;
          for (uint32_t j = start; j < end; j++) {
            uint32_t fat = entries[j].at, flen = entries[j].len;
            if (p + (int64_t)flen <= newsize && memcmp(old + fat, made + p, flen) == 0) { found = &entries[j]; break; }
          }
          break;
        }
        idx = (idx + 1) & mask;
      }
    }
    if (found) {
      runs_push(&out, (Run){ p, (int64_t)found->at, (int64_t)found->len });
      p += (int64_t)found->len;
      if (p + WINDOW > newsize) break;
      h = roll_hash(made + p, WINDOW);
    } else {
      if (p + WINDOW >= newsize) break;
      h = h * HASH_MUL - (uint32_t)made[p] * top + (uint32_t)made[p + WINDOW];
      p++;
    }
  }
  free(bits);
  free(entries);
  free(table);
  return out;
}

typedef struct { uint32_t hash, off_plus_1; } BlockSlot;

// Both probes use the high bits so the multiplication mixes in the low bits.
enum { BLOOM_LOG = 19 };
static inline uint32_t bloom_word(uint32_t h) { return h >> (32 - BLOOM_LOG); }
static inline uint32_t bloom_bit(uint32_t h) { return 1u << ((h >> (27 - BLOOM_LOG)) & 31); }

static void look_gap(const uint8_t *old, int64_t oldsize, const uint8_t *made, int64_t from, int64_t to,
                     const uint32_t *bits, const BlockSlot *table, uint32_t mask, uint32_t top, RunVec *out) {
  int64_t p = from;
  if (to - p < BLOCK) return;
  uint32_t h = roll_hash(made + p, BLOCK);
  for (;;) {
    int64_t o = -1;
    uint32_t h2 = h * 0x9e3779b1u;
    if ((bits[bloom_word(h)] & bloom_bit(h)) && (bits[bloom_word(h2)] & bloom_bit(h2))) {
      uint32_t idx = (h ^ (h >> 16)) & mask;
      while (table[idx].off_plus_1 != 0) {
        if (table[idx].hash == h) { o = (int64_t)(table[idx].off_plus_1 - 1u); break; }
        idx = (idx + 1) & mask;
      }
    }
    if (o >= 0 && memcmp(old + o, made + p, BLOCK) == 0) {
      int64_t back = 0;
      int64_t most = (p - from) < o ? (p - from) : o;
      while (back < most && made[p - back - 1] == old[o - back - 1]) back++;
      int64_t len = BLOCK;
      int64_t ahead = (to - p) < (oldsize - o) ? (to - p) : (oldsize - o);
      while (len < ahead && made[p + len] == old[o + len]) len++;
      runs_push(out, (Run){ p - back, o - back, back + len });
      // Follow the offset across relocations. Resume hashing at the last exact end (p), even if
      // the probe went farther: a different offset may match immediately after that end.
      int64_t off = o - p, limit = p + ahead;
      p += len;
      int64_t cur = p;
      int bad = 0;
      while (cur + 16 <= limit && bad < 4) {
        int eq = 0;
        for (int k = 0; k < 16; k++) if (old[cur + off + k] == made[cur + k]) eq++;
        if (eq == 16) {
          bad = 0;
          int64_t s = cur, e = cur + 16;
          while (s > p && made[s - 1] == old[s - 1 + off]) s--;
          while (e < limit && made[e] == old[e + off]) e++;
          runs_push(out, (Run){ s, s + off, e - s });
          p = cur = e;
        } else if (eq >= 8) {
          bad = 0;
          cur += 8;
        } else {
          bad++;
          cur += 16;
        }
      }
      if (p + BLOCK > to) return;
      h = roll_hash(made + p, BLOCK);
    } else {
      if (p + BLOCK >= to) return;
      h = h * HASH_MUL - (uint32_t)made[p] * top + (uint32_t)made[p + BLOCK];
      p++;
    }
  }
}

static RunVec find_same_blocks(const uint8_t *old, int64_t oldsize, const uint8_t *made, int64_t newsize, const Run *wf, int64_t nwf) {
  RunVec out = { NULL, 0, 0 };
  if (newsize < BLOCK || oldsize < BLOCK) {
    for (int64_t i = 0; i < nwf; i++) runs_push(&out, wf[i]);
    return out;
  }
  uint32_t *bits = zalloc((size_t)(1u << BLOOM_LOG) * sizeof(uint32_t));
  size_t nblocks = (size_t)(oldsize / BLOCK);
  size_t cap = next_pow2(nblocks * 2);
  uint32_t mask = (uint32_t)(cap - 1);
  BlockSlot *table = zalloc(cap * sizeof(BlockSlot));
  for (int64_t at = 0; at + BLOCK <= oldsize; at += BLOCK) {
    if (is_flat(old + at, BLOCK)) continue;
    uint32_t h = roll_hash(old + at, BLOCK);
    uint32_t idx = (h ^ (h >> 16)) & mask;
    int exists = 0;
    while (table[idx].off_plus_1 != 0) {
      if (table[idx].hash == h) { exists = 1; break; }
      idx = (idx + 1) & mask;
    }
    if (!exists) {
      table[idx].hash = h;
      table[idx].off_plus_1 = (uint32_t)at + 1u;
      uint32_t h2 = h * 0x9e3779b1u;
      bits[bloom_word(h)] |= bloom_bit(h);
      bits[bloom_word(h2)] |= bloom_bit(h2);
    }
  }
  uint32_t top = hash_pow(BLOCK);
  int64_t at = 0;
  for (int64_t i = 0; i < nwf; i++) {
    look_gap(old, oldsize, made, at, wf[i].made, bits, table, mask, top, &out);
    runs_push(&out, wf[i]);
    at = wf[i].made + wf[i].len;
  }
  look_gap(old, oldsize, made, at, newsize, bits, table, mask, top, &out);
  free(bits);
  free(table);
  return out;
}

static int by_start(const void *a, const void *b) {
  const Span *x = a, *y = b;
  if (x->start != y->start) return x->start < y->start ? -1 : 1;
  if (x->end != y->end) return x->end < y->end ? -1 : 1;
  return 0;
}

// --- the chunks out ---

typedef struct {
  FILE *out;
  uint8_t *buf, *packed;
  size_t fill, bound;
  z_stream zs;
  int raw;
} Chunker;

static void put_u32(uint8_t *b, uint32_t v) { b[0] = v; b[1] = v >> 8; b[2] = v >> 16; b[3] = v >> 24; }

static void flush(Chunker *c) {
  if (c->fill == 0) return;
  if (c->raw) {
    if (fwrite(c->buf, 1, c->fill, c->out) != c->fill) die("writing the records");
    c->fill = 0;
    return;
  }
  if (deflateReset(&c->zs) != Z_OK) die("deflateReset");
  c->zs.next_in = c->buf;
  c->zs.avail_in = (uInt)c->fill;
  c->zs.next_out = c->packed;
  c->zs.avail_out = (uInt)c->bound;
  if (deflate(&c->zs, Z_FINISH) != Z_STREAM_END) die("deflate did not finish a chunk");
  size_t packed = c->bound - c->zs.avail_out;
  uint8_t head[8];
  put_u32(head, (uint32_t)c->fill);
  put_u32(head + 4, (uint32_t)packed);
  if (fwrite(head, 1, 8, c->out) != 8 || fwrite(c->packed, 1, packed, c->out) != packed) die("writing the chunks");
  c->fill = 0;
}

static void extra(Chunker *c, const uint8_t *from, int64_t n) {
  while (n > 0) {
    size_t k = CHUNK - c->fill;
    if ((int64_t)k > n) k = (size_t)n;
    memcpy(c->buf + c->fill, from, k);
    c->fill += k;
    from += k;
    n -= (int64_t)k;
    if (c->fill == CHUNK) flush(c);
  }
}

static void diff(Chunker *c, const uint8_t *made, const uint8_t *old, int64_t n) {
  while (n > 0) {
    size_t k = CHUNK - c->fill;
    if ((int64_t)k > n) k = (size_t)n;
    uint8_t *to = c->buf + c->fill;
    for (size_t i = 0; i < k; i++) to[i] = (uint8_t)(made[i] - old[i]);
    c->fill += k;
    made += k;
    old += k;
    n -= (int64_t)k;
    if (c->fill == CHUNK) flush(c);
  }
}

static void record(Chunker *c, int64_t x, int64_t y, int64_t z) {
  uint8_t b[24];
  int64_t v[3] = { x, y, z };
  for (int j = 0; j < 3; j++) {
    uint64_t u = (uint64_t)v[j];
    for (int i = 0; i < 8; i++) b[j * 8 + i] = (uint8_t)(u >> (8 * i));
  }
  extra(c, b, 24);
}

// --- bsdiff (delta.ts's bsdiff) ---

typedef struct {
  const uint8_t *old, *made;
  int64_t oldsize, newsize;
  const int32_t *I;
  int64_t In;
  const int32_t *starts;
  const Run *known;
  int64_t nknown, k;
} Search;

static int64_t matchlen(const Search *S, int64_t o, int64_t s) {
  int64_t n = S->oldsize - o < S->newsize - s ? S->oldsize - o : S->newsize - s, i = 0;
  const uint8_t *a = S->old + o, *b = S->made + s;
  while (i + 8 <= n) {
    uint64_t x, y;
    memcpy(&x, a + i, 8);
    memcpy(&y, b + i, 8);
#if defined(__GNUC__) && defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    if (x != y) return i + (__builtin_ctzll(x ^ y) >> 3);
#else
    if (x != y) break;
#endif
    i += 8;
  }
  while (i < n && a[i] == b[i]) i++;
  return i;
}

static uint64_t be64(const uint8_t *p) {
#if defined(__GNUC__) && defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
  uint64_t v;
  memcpy(&v, p, sizeof v);
  return __builtin_bswap64(v);
#else
  uint64_t v = 0;
  for (int i = 0; i < 8; i++) v = v << 8 | p[i];
  return v;
#endif
}

// (the first 8 bytes compared here: most searches end in them, and a call to memcmp for each step was half of the
// whole search's time)
static int below(const Search *S, int64_t o, int64_t s) {
  int64_t n = S->oldsize - o < S->newsize - s ? S->oldsize - o : S->newsize - s;
  if (n >= 8) {
    uint64_t x = be64(S->old + o), y = be64(S->made + s);
    if (x != y) return x < y;
  }
  return n > 0 && memcmp(S->old + o, S->made + s, (size_t)n) < 0;
}

static int64_t search_sa(const Search *S, int64_t scan, int64_t *pos) {
  int64_t st = 0, en = S->In - 1;
  if (S->starts && scan + 3 <= S->newsize) {
    int32_t p = (S->made[scan] << 16) | (S->made[scan + 1] << 8) | S->made[scan + 2];
    st = (int64_t)S->starts[p] - 1;
    en = S->starts[p + 1] < S->In - 1 ? S->starts[p + 1] : S->In - 1;
  }
  while (en - st >= 2) {
    int64_t x = st + ((en - st) >> 1);
#if defined(__GNUC__) || defined(__clang__)
    // (either half's middle asked for while this one is compared: each step is a miss of the cache)
    __builtin_prefetch(&S->I[st + ((x - st) >> 1)]);
    __builtin_prefetch(&S->I[x + ((en - x) >> 1)]);
#endif
    if (below(S, S->I[x], scan)) st = x; else en = x;
  }
  int64_t x = matchlen(S, S->I[st], scan), y = matchlen(S, S->I[en], scan);
  if (x > y) { *pos = S->I[st]; return x; }
  *pos = S->I[en];
  return y;
}

static void bsdiff(Search *S, Chunker *out) {
  const uint8_t *old = S->old, *made = S->made;
  int64_t oldsize = S->oldsize, newsize = S->newsize;
#define AT(i) ((i) >= 0 && (i) < oldsize ? (int)old[i] : -1)
  int64_t scan = 0, len = 0, pos = 0, lastscan = 0, lastpos = 0, lastoffset = 0;
  while (scan < newsize) {
    int64_t oldscore = 0, scsc = (scan += len);
    int64_t misses = 0;
    for (; scan < newsize;) {
      while (S->k < S->nknown && S->known[S->k].made + S->known[S->k].len <= scan) S->k++;
      const Run *run = S->k < S->nknown ? &S->known[S->k] : NULL;
      int64_t cur = scan + lastoffset;
      if (run && run->made <= scan) {
        pos = run->old + (scan - run->made);
        int64_t n = run->made + run->len - scan;
        len = n + matchlen(S, pos + n, scan + n);
      } else {
        if (cur >= 0 && cur + 16 <= oldsize && scan + 16 <= newsize) {
          if (memcmp(old + cur, made + scan, 16) == 0) {
            pos = cur;
            len = 16 + matchlen(S, cur + 16, scan + 16);
            if (scsc < scan + len) {
              oldscore += scan + len - scsc;
              scsc = scan + len;
            }
            if (len == oldscore) break;
          } else {
            // Two relocations in four ARM64 instructions can change six bytes. Recheck halfway through.
            int eq = 0;
            for (int k = 0; k < 16; k++) if (old[cur + k] == made[scan + k]) eq++;
            if (eq >= 10) {
              misses = 0;
              int64_t step = 8;
              if (run && run->made > scan && run->made - scan < step) step = run->made - scan;
              if (scan + step > newsize) step = newsize - scan;
              for (int i = 0; i < step; i++) {
                if (scan < scsc && AT(scan + lastoffset) == made[scan]) oldscore--;
                scan++;
              }
              if (scsc < scan) scsc = scan;
              continue;
            }
          }
        }
        len = search_sa(S, scan, &pos);
      }
      // oldscore counts matches at the current offset in [scan, scsc).
      // When the match uses that offset, every new byte counts.
      if (pos == cur && len > 0) {
        if (scsc < scan + len) {
          oldscore += scan + len - scsc;
          scsc = scan + len;
        }
      } else {
        for (; scsc < scan + len; scsc++) if (AT(scsc + lastoffset) == made[scsc]) oldscore++;
      }
      if ((len == oldscore && len != 0) || len > oldscore + 8) break;
      // Skip more bytes only after repeated short matches with no score at the current offset.
      if (len <= 8 && oldscore == 0) misses++; else misses = 0;
      int64_t step = misses >= 16 ? 8 : misses >= 4 ? 4 : 2;
      if (run && run->made > scan && run->made - scan < step) step = run->made - scan;
      if (scan + step > newsize) step = newsize - scan;
      for (int i = 0; i < step; i++) {
        if (scan < scsc && AT(scan + lastoffset) == made[scan]) oldscore--;
        scan++;
      }
      if (scsc < scan) scsc = scan;
    }
    if (len == oldscore && scan != newsize) continue;
    int64_t s = 0, Sf = 0, lenf = 0;
    for (int64_t i = 0; lastscan + i < scan && lastpos + i < oldsize;) {
      if (old[lastpos + i] == made[lastscan + i]) s++;
      i++;
      if (s * 2 - i > Sf * 2 - lenf) { Sf = s; lenf = i; }
    }
    int64_t lenb = 0;
    if (scan < newsize) {
      int64_t Sb = 0;
      s = 0;
      for (int64_t i = 1; scan >= lastscan + i && pos >= i; i++) {
        if (old[pos - i] == made[scan - i]) s++;
        if (s * 2 - i > Sb * 2 - lenb) { Sb = s; lenb = i; }
      }
    }
    if (lastscan + lenf > scan - lenb) {
      int64_t overlap = lastscan + lenf - (scan - lenb), Ss = 0, lens = 0;
      s = 0;
      for (int64_t i = 0; i < overlap; i++) {
        if (made[lastscan + lenf - overlap + i] == old[lastpos + lenf - overlap + i]) s++;
        if (made[scan - lenb + i] == old[pos - lenb + i]) s--;
        if (s > Ss) { Ss = s; lens = i + 1; }
      }
      lenf += lens - overlap;
      lenb -= lens;
    }
    int64_t y = scan - lenb - (lastscan + lenf);
    record(out, lenf, y, pos - lenb - (lastpos + lenf));
    diff(out, made + lastscan, old + lastpos, lenf);
    extra(out, made + lastscan + lenf, y);
    lastscan = scan - lenb;
    lastpos = pos - lenb;
    lastoffset = pos - scan;
  }
#undef AT
}

// --- verifying chunks (equivalent to station/src/updates/delta.ts patch()) ---

static uint32_t get_u32(const uint8_t *b) {
  return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
}

static void verify_fail(const char *unlink_path, const char *what) {
  if (unlink_path) drop_file(unlink_path);
  errno = 0;
  die(what);
}

static void verify_fail_at(const char *unlink_path, const char *what, int64_t offset) {
  if (unlink_path) drop_file(unlink_path);
  fprintf(stderr, "delta-fast: %s at %lld\n", what, (long long)offset);
  exit(1);
}

typedef struct {
  const uint8_t *data;
  size_t total, at;
  uint8_t *buf;
  size_t buf_len, pos;
  z_stream is;
  const char *unlink_path;
  int raw;
} VerifyReader;

static int vr_next_chunk(VerifyReader *vr) {
  if (vr->at == vr->total) return 0;
  if (vr->raw) {
    // (the records undeflated: read where they are, a chunk's worth at a time)
    size_t k = vr->total - vr->at < CHUNK ? vr->total - vr->at : CHUNK;
    vr->buf = (uint8_t *)(uintptr_t)(vr->data + vr->at);
    vr->at += k;
    vr->buf_len = k;
    vr->pos = 0;
    return 1;
  }
  if (vr->total - vr->at < 8) verify_fail(vr->unlink_path, "a chunk header is cut short");
  uint32_t raw_len = get_u32(vr->data + vr->at);
  uint32_t packed_len = get_u32(vr->data + vr->at + 4);
  vr->at += 8;
  if (raw_len == 0 || raw_len > CHUNK) verify_fail(vr->unlink_path, "invalid chunk raw_len");
  if ((size_t)packed_len > vr->total - vr->at) verify_fail(vr->unlink_path, "a chunk is cut short");
  if (inflateReset(&vr->is) != Z_OK) verify_fail(vr->unlink_path, "inflateReset");
  vr->is.next_in = (Bytef *)(vr->data + vr->at);
  vr->is.avail_in = (uInt)packed_len;
  vr->is.next_out = vr->buf;
  vr->is.avail_out = (uInt)raw_len;
  int zr = inflate(&vr->is, Z_FINISH);
  if (zr != Z_STREAM_END || vr->is.avail_in != 0 || vr->is.avail_out != 0) {
    verify_fail(vr->unlink_path, "a chunk does not inflate to its raw_len");
  }
  vr->at += packed_len;
  vr->buf_len = raw_len;
  vr->pos = 0;
  return 1;
}

static size_t vr_take(VerifyReader *vr, size_t max) {
  while (vr->pos == vr->buf_len) {
    if (!vr_next_chunk(vr)) verify_fail(vr->unlink_path, "the delta's stream ends early");
  }
  size_t avail = vr->buf_len - vr->pos;
  return max < avail ? max : avail;
}

static int64_t read_i64_checked(const uint8_t *b, const char *unlink_path) {
  uint32_t lo = get_u32(b);
  uint32_t hi_u = get_u32(b + 4);
  int32_t hi = (int32_t)hi_u;
  if (hi > 0x1fffff || hi < -0x200000) verify_fail(unlink_path, "a record's number is too large");
  return (int64_t)(((uint64_t)hi_u << 32) | (uint64_t)lo);
}

static void verify_chunks(const uint8_t *old, int64_t oldsize, const uint8_t *made, int64_t newsize,
                          const char *chunks_path, int unlink_on_fail, int raw) {
  const char *unlink_path = unlink_on_fail ? chunks_path : NULL;
#ifdef _WIN32
  Mapped whole = read_whole(chunks_path, unlink_path);
  size_t total = whole.n;
  const uint8_t *data = whole.p;
#else
  int fd = open(chunks_path, O_RDONLY);
  if (fd < 0) {
    int saved = errno;
    if (unlink_path) drop_file(unlink_path);
    errno = saved;
    die(chunks_path);
  }
  struct stat st;
  if (fstat(fd, &st) != 0) {
    int saved = errno;
    close(fd);
    if (unlink_path) drop_file(unlink_path);
    errno = saved;
    die(chunks_path);
  }
  if (st.st_size > 0x7ffffffe) {
    close(fd);
    if (unlink_path) drop_file(unlink_path);
    errno = EFBIG;
    die(chunks_path);
  }
  size_t total = (size_t)st.st_size;
  static const uint8_t none[1] = { 0 };
  const uint8_t *data = none;
  if (total > 0) {
    void *mp = mmap(NULL, total, PROT_READ, MAP_PRIVATE, fd, 0);
    if (mp == MAP_FAILED) {
      int saved = errno;
      close(fd);
      if (unlink_path) drop_file(unlink_path);
      errno = saved;
      die(chunks_path);
    }
    data = mp;
  }
  close(fd);

#endif

  VerifyReader vr = { 0 };
  vr.data = data;
  vr.total = total;
  vr.unlink_path = unlink_path;
  vr.raw = raw;
  if (!raw) {
    vr.buf = alloc(CHUNK);
    if (inflateInit2(&vr.is, -15) != Z_OK) verify_fail(unlink_path, "inflateInit2");
  }

  int64_t o = 0, p = 0;
  uint8_t ctrl[24];
  while (o < newsize) {
    for (size_t got = 0; got < 24;) {
      size_t k = vr_take(&vr, 24 - got);
      memcpy(ctrl + got, vr.buf + vr.pos, k);
      vr.pos += k;
      got += k;
    }
    int64_t x = read_i64_checked(ctrl, unlink_path);
    int64_t y = read_i64_checked(ctrl + 8, unlink_path);
    int64_t z = read_i64_checked(ctrl + 16, unlink_path);
    if (x < 0 || y < 0) verify_fail(unlink_path, "a record with a negative length");
    if (x > newsize - o || y > newsize - o - x) verify_fail(unlink_path, "a record goes past made_size");
    for (int64_t left = x; left > 0;) {
      size_t want = left < CHUNK ? (size_t)left : CHUNK;
      size_t k = vr_take(&vr, want);
      const uint8_t *b = vr.buf + vr.pos;
      if (p >= 0 && (int64_t)k <= oldsize && p <= oldsize - (int64_t)k) {
        for (size_t i = 0; i < k; i++) {
          if ((uint8_t)(b[i] + old[p + (int64_t)i]) != made[o + (int64_t)i]) {
            verify_fail_at(unlink_path, "what the delta makes differs from the package", o + (int64_t)i);
          }
        }
      } else {
        for (size_t i = 0; i < k; i++) {
          uint8_t ob = (p <= oldsize - 1 - (int64_t)i && p + (int64_t)i >= 0) ? old[p + (int64_t)i] : 0;
          if ((uint8_t)(b[i] + ob) != made[o + (int64_t)i]) {
            verify_fail_at(unlink_path, "what the delta makes differs from the package", o + (int64_t)i);
          }
        }
      }
      if (p > INT64_MAX - (int64_t)k) verify_fail(unlink_path, "old offset overflow");
      vr.pos += k;
      p += (int64_t)k;
      o += (int64_t)k;
      left -= (int64_t)k;
    }
    for (int64_t left = y; left > 0;) {
      size_t want = left < CHUNK ? (size_t)left : CHUNK;
      size_t k = vr_take(&vr, want);
      if (memcmp(vr.buf + vr.pos, made + o, k) != 0) {
        verify_fail_at(unlink_path, "what the delta makes differs from the package", o);
      }
      vr.pos += k;
      o += (int64_t)k;
      left -= (int64_t)k;
    }
    if ((z > 0 && p > INT64_MAX - z) || (z < 0 && p < INT64_MIN - z)) {
      verify_fail(unlink_path, "old offset overflow");
    }
    p += z;
  }
  if (vr.pos != vr.buf_len || vr.at != vr.total) {
    verify_fail(unlink_path, "the delta's stream goes on past made_size");
  }
  if (!raw) {
    inflateEnd(&vr.is);
    free(vr.buf);
  }
#ifdef _WIN32
  free((void *)whole.p);
#else
  if (total > 0) munmap((void *)data, total);
#endif
}

int main(int argc, char **argv) {
  int files_mode = 0, verify_mode = 0, check_only = 0, raw_out = 0;
  int argi = 1;
  while (argi < argc && argv[argi][0] == '-') {
    if (strcmp(argv[argi], "--files") == 0) files_mode = 1;
    else if (strcmp(argv[argi], "--verify") == 0) verify_mode = 1;
    else if (strcmp(argv[argi], "--check-only") == 0) check_only = 1;
    else if (strcmp(argv[argi], "--raw-out") == 0) raw_out = 1;
    else break;
    argi++;
  }
  int rest = argc - argi;
#ifdef DELTA_NO_ZLIB
  if (!raw_out) {
    fprintf(stderr, "delta-fast: built without zlib (-DDELTA_NO_ZLIB): only --raw-out\n");
    return 2;
  }
#endif
  if (check_only) {
    if (files_mode || verify_mode || rest != 3) {
      fprintf(stderr, "usage: delta-fast [--raw-out] [--verify] OLD MADE RUNS OUT | delta-fast --files [--raw-out] [--verify] OLD MADE FILES OUT | delta-fast --check-only [--raw-out] OLD MADE CHUNKS\n");
      return 2;
    }
    errno = 0;
    Mapped old = map(argv[argi]), made = map(argv[argi + 1]);
    verify_chunks(old.p, (int64_t)old.n, made.p, (int64_t)made.n, argv[argi + 2], 0, raw_out);
    return 0;
  }
  if (rest != 4) {
    fprintf(stderr, "usage: delta-fast [--raw-out] [--verify] OLD MADE RUNS OUT | delta-fast --files [--raw-out] [--verify] OLD MADE FILES OUT | delta-fast --check-only [--raw-out] OLD MADE CHUNKS\n");
    return 2;
  }
  errno = 0;
  const char *old_path = argv[argi];
  const char *made_path = argv[argi + 1];
  const char *third_path = argv[argi + 2];
  const char *out_path = argv[argi + 3];
  Mapped old = map(old_path), made = map(made_path), third = map(third_path);
  int64_t oldsize = (int64_t)old.n;
  Run *runs = NULL;
  int64_t nruns = 0;
  if (files_mode) {
    RunVec wf = find_whole_files(old.p, oldsize, made.p, (int64_t)made.n, third.p, third.n);
    RunVec sb = find_same_blocks(old.p, oldsize, made.p, (int64_t)made.n, wf.data, wf.len);
    free(wf.data);
    runs = sb.data;
    nruns = sb.len;
  } else {
    if (third.n % 12 != 0) { errno = 0; die("the runs file is not 12-byte records"); }
    nruns = (int64_t)(third.n / 12);
    runs = alloc((size_t)nruns * sizeof(Run));
    for (int64_t i = 0; i < nruns; i++) {
      const uint8_t *b = third.p + i * 12;
      uint32_t v[3];
      for (int j = 0; j < 3; j++) v[j] = (uint32_t)b[j * 4] | (uint32_t)b[j * 4 + 1] << 8 | (uint32_t)b[j * 4 + 2] << 16 | (uint32_t)b[j * 4 + 3] << 24;
      runs[i] = (Run){ v[0], v[1], v[2] };
      if (runs[i].old + runs[i].len > oldsize || runs[i].made + runs[i].len > (int64_t)made.n ||
          memcmp(old.p + runs[i].old, made.p + runs[i].made, (size_t)runs[i].len) != 0) {
        errno = 0;
        die("a run is out of place or not the old bytes it says");
      }
    }
  }

  // what of the old blob is outside the runs, and whether that is sorted alone (delta.ts's makeDelta, WHOLE_ENOUGH)
  Span *taken = alloc((size_t)(nruns + 1) * sizeof(Span));
  // Leave short gaps between runs at the same offset to bsdiff's diff bytes.
  for (int64_t i = 0; i < nruns; i++) {
    int64_t end = runs[i].old + runs[i].len;
    if (i + 1 < nruns && runs[i + 1].old - runs[i + 1].made == runs[i].old - runs[i].made) {
      int64_t gap = runs[i + 1].old - end;
      if (gap > 0 && gap <= 1024) end = runs[i + 1].old;
    }
    taken[i] = (Span){ runs[i].old, end };
  }
  qsort(taken, (size_t)nruns, sizeof(Span), by_start);
  taken[nruns] = (Span){ oldsize, oldsize };
  int64_t o = 0, m = 0;
  for (int64_t i = 0; i <= nruns; i++) {
    if (taken[i].start > o) m += taken[i].start - o;
    if (taken[i].end > o) o = taken[i].end;
  }
  int64_t covered = oldsize - m;
  int sparse = covered > 0 && covered * 8 >= oldsize;

  int32_t *I, *starts = NULL;
  int64_t In;
  if (sparse) {
    uint8_t *reduced = alloc((size_t)m);
    int32_t *at = alloc((size_t)m * 4);
    int64_t r = 0;
    o = 0;
    for (int64_t i = 0; i <= nruns; i++) {
      if (taken[i].start > o) {
        memcpy(reduced + r, old.p + o, (size_t)(taken[i].start - o));
        for (int64_t j = o; j < taken[i].start; j++) at[r++] = (int32_t)j;
      }
      if (taken[i].end > o) o = taken[i].end;
    }
    In = m + 1;
    I = alloc((size_t)In * 4);
    I[0] = (int32_t)oldsize;
    build_suffix_array(reduced, (int32_t)m, I + 1);
    for (int64_t i = 1; i <= m; i++) I[i] = at[I[i]];
    free(at);
    if (m >= PREFIXED_FROM) starts = prefix_starts(reduced, (int32_t)m);
    free(reduced);
  } else {
    In = oldsize + 1;
    I = alloc((size_t)In * 4);
    I[0] = (int32_t)oldsize;
    build_suffix_array(old.p, (int32_t)oldsize, I + 1);
    if (oldsize >= PREFIXED_FROM) starts = prefix_starts(old.p, (int32_t)oldsize);
  }
  free(taken);

  Chunker c = { 0 };
  c.out = fopen(out_path, "wb");
  if (!c.out) die(out_path);
  c.raw = raw_out;
  if (!raw_out) {
    if (deflateInit2(&c.zs, 6, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK) { errno = 0; die("deflateInit2"); }
    c.bound = deflateBound(&c.zs, CHUNK);
    c.packed = alloc(c.bound);
  }
  c.buf = alloc(CHUNK);

  // (the whole old blob sorted: searched without the runs, as delta.ts's bsdiff(old, made))
  Search S = { old.p, made.p, oldsize, (int64_t)made.n, I, In, starts, runs, sparse ? nruns : 0, 0 };
  bsdiff(&S, &c);
  flush(&c);
  if (!raw_out) deflateEnd(&c.zs);
  if (fflush(c.out) != 0 || fclose(c.out) != 0) die("writing the chunks");
  free(c.buf);
  free(c.packed);
  free(I);
  free(starts);
  free(runs);
  if (verify_mode) verify_chunks(old.p, oldsize, made.p, (int64_t)made.n, out_path, 1, raw_out);
#ifdef _WIN32
  free((void *)old.p);
  free((void *)made.p);
  free((void *)third.p);
#endif
  return 0;
}
