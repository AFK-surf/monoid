// Included once, by station_host.c. The shell static archive already contains
// zstd-sys 1.5.7. Use only the public stable zstd.h ABI (no system zstd).
#include <stdarg.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#include <winioctl.h>
#endif
typedef struct {
    const void *src;
    size_t size, pos;
} ZIn;
typedef struct {
    void *dst;
    size_t size, pos;
} ZOut;
extern void *ZSTD_createCCtx(void), *ZSTD_createDCtx(void);
extern size_t ZSTD_freeCCtx(void *), ZSTD_freeDCtx(void *);
extern size_t ZSTD_CCtx_reset(void *, int), ZSTD_DCtx_reset(void *, int);
extern size_t ZSTD_CCtx_setParameter(void *, int, int);
extern size_t ZSTD_compress2(void *, void *, size_t, const void *, size_t);
extern size_t ZSTD_compressStream2(void *, ZOut *, ZIn *, int);
extern size_t ZSTD_decompressStream(void *, ZOut *, ZIn *);
extern unsigned ZSTD_isError(size_t);
extern const char *ZSTD_getErrorName(size_t);
extern size_t ZSTD_compressBound(size_t), ZSTD_CStreamOutSize(void), ZSTD_DStreamOutSize(void);
enum { Z_LEVEL = 100, Z_WINDOW = 101, Z_CHECKSUM = 201, Z_SESSION = 1, Z_CONTINUE = 0, Z_FLUSH = 1, Z_END = 2 };
typedef struct {
    void *c, *d;
    int configured, level, window, checksum;
} ZScratch;
static void z_release(ZScratch *s) {
    if (s) {
        ZSTD_freeCCtx(s->c);
        ZSTD_freeDCtx(s->d);
        free(s);
    }
}
#ifdef _WIN32
static DWORD z_key;
static INIT_ONCE z_once = INIT_ONCE_STATIC_INIT;
static void CALLBACK z_destruct(void *p) { z_release(p); }
static BOOL CALLBACK z_init(PINIT_ONCE o, void *p, void **ctx) {
    (void)o;
    (void)p;
    (void)ctx;
    z_key = FlsAlloc(z_destruct);
    return z_key != FLS_OUT_OF_INDEXES;
}
static ZScratch *z_scratch(void) {
    if (!InitOnceExecuteOnce(&z_once, z_init, NULL, NULL))
        return NULL;
    ZScratch *s = FlsGetValue(z_key);
    if (!s) {
        s = calloc(1, sizeof *s);
        if (!FlsSetValue(z_key, s)) {
            free(s);
            return NULL;
        }
    }
    return s;
}
#else
static pthread_key_t z_key;
static pthread_once_t z_once = PTHREAD_ONCE_INIT;
static int z_key_error;
static void z_destruct(void *p) { z_release(p); }
static void z_init(void) { z_key_error = pthread_key_create(&z_key, z_destruct); }
static ZScratch *z_scratch(void) {
    pthread_once(&z_once, z_init);
    if (z_key_error)
        return NULL;
    ZScratch *s = pthread_getspecific(z_key);
    if (!s) {
        s = calloc(1, sizeof *s);
        if (pthread_setspecific(z_key, s)) {
            free(s);
            return NULL;
        }
    }
    return s;
}
#endif

typedef struct {
    uint8_t *p;
    size_t n, cap;
} ZBuf;
typedef struct {
    char *file, *hash;
    size_t off, len, size;
    int link;
} ZPiece;
typedef struct {
    size_t at, packed, raw;
} ZFrame;
typedef struct ZJob {
    char op[24], error[256];
    char *path, *out, *same, *into;
    int level, window, finish, unzstd, has_most, has_frames, has_pieces, has_data, priv;
    size_t most, chunk, segment, count, cap;
    ZFrame *frames;
    ZPiece *pieces;
    uint64_t id, call;
    uintptr_t gen;
    ZBuf meta, data;
    const uint8_t *src;
    size_t n;
    struct ZJob *next;
} ZJob;
static int z_fail(ZJob *q, const char *fmt, ...) {
    if (!q->error[0]) {
        va_list ap;
        va_start(ap, fmt);
        vsnprintf(q->error, sizeof q->error, fmt, ap);
        va_end(ap);
    }
    return 0;
}
static int z_ok(ZJob *q, size_t r) { return !ZSTD_isError(r) || z_fail(q, "%s", ZSTD_getErrorName(r)); }
static int z_room(ZJob *q, ZBuf *b, size_t n, size_t limit) {
    if (n <= b->cap)
        return 1;
    if (n > limit || n > INT_MAX)
        return z_fail(q, "output too large");
    size_t cap = b->cap * 2;
    if (cap < n)
        cap = n;
    if (cap > limit)
        cap = limit;
    if (cap > INT_MAX)
        cap = INT_MAX;
    void *p = realloc(b->p, cap);
    if (!p)
        return z_fail(q, "out of memory");
    b->cap = cap;
    b->p = p;
    return 1;
}
static int z_meta(ZJob *q, const char *fmt, ...) {
    ZBuf *b = &q->meta;
    if (!z_room(q, b, b->n + 160, INT_MAX))
        return 0;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf((char *)b->p + b->n, 160, fmt, ap);
    va_end(ap);
    if (n < 0 || n >= 160)
        return z_fail(q, "invalid result");
    b->n += n;
    return 1;
}
void *sth_z_new(const char *op) {
    ZJob *q = calloc(1, sizeof *q);
    if (!q)
        abort();
    snprintf(q->op, sizeof q->op, "%s", op);
    q->most = SIZE_MAX;
    q->level = 3;
    q->window = 20;
    return q;
}
void sth_z_number(ZJob *q, const char *k, int64_t v) {
    if (!strcmp(k, "id"))
        q->id = v > 0 ? (uint64_t)v : 0;
    else if (!strcmp(k, "level"))
        q->level = (int)v;
    else if (!strcmp(k, "window"))
        q->window = v < 0 ? 20 : (int)v;
    else if (!strcmp(k, "finish"))
        q->finish = 1;
    else if (!strcmp(k, "unzstd"))
        q->unzstd = 1;
    else if (!strcmp(k, "segment"))
        q->segment = v > 0 ? (size_t)v : 0;
    else if (!strcmp(k, "pieces")) {
        q->has_pieces = 1;
        if (v < 0)
            z_fail(q, "bad piece");
    } else if (!strcmp(k, "frames")) {
        q->has_frames = 1;
        if (v < 0)
            z_fail(q, "bad frame");
    } else if (!strcmp(k, "chunk")) {
        if (v <= 0)
            z_fail(q, "invalid zstd chunk size");
        else
            q->chunk = v;
    } else if (!strcmp(k, "most")) {
        if (v < 0)
            z_fail(q, "invalid zstd output limit");
        else {
            q->most = v;
            q->has_most = 1;
        }
    } else
        z_fail(q, "bad arguments");
}
static char *z_copy(ZJob *q, const char *s, int n) {
    if ((size_t)n != strlen(s)) {
        z_fail(q, "invalid path");
        return NULL;
    }
    char *p = strdup(s);
    if (!p)
        z_fail(q, "out of memory");
    return p;
}
void sth_z_string(ZJob *q, const char *k, const char *v, int n) {
    char **dest = !strcmp(k, "path")   ? &q->path
                  : !strcmp(k, "out")  ? &q->out
                  : !strcmp(k, "same") ? &q->same
                                       : &q->into;
    free(*dest);
    *dest = z_copy(q, v, n);
}
static void *z_rows(ZJob *q, void *old, size_t width) {
    if (q->count < q->cap)
        return old;
    size_t cap = q->cap ? q->cap * 2 : 8;
    void *p = realloc(old, cap * width);
    if (!p) {
        z_fail(q, "out of memory");
        return old;
    }
    q->cap = cap;
    return p;
}
void sth_z_piece(ZJob *q, const char *file, int n, int64_t off, int64_t len, int64_t size, const char *hash, int link) {
    if (strcmp(q->op, "zstd.pack") || q->error[0])
        return;
    if (off < 0 || len < 0 || size < 0 || !n) {
        z_fail(q, "bad piece");
        return;
    }
    q->pieces = z_rows(q, q->pieces, sizeof(ZPiece));
    if (!q->error[0])
        q->pieces[q->count++] = (ZPiece){z_copy(q, file, n), z_copy(q, hash, (int)strlen(hash)), off, len, size, link};
}
void sth_z_frame(ZJob *q, int64_t at, int64_t packed, int64_t raw) {
    if (strcmp(q->op, "zstd.check") || q->error[0])
        return;
    if (at < 0 || packed < 0 || raw < 0) {
        z_fail(q, "bad frame");
        return;
    }
    q->frames = z_rows(q, q->frames, sizeof(ZFrame));
    if (!q->error[0])
        q->frames[q->count++] = (ZFrame){at, packed, raw};
}
void sth_z_free(ZJob *q) {
    if (q->pieces)
        for (size_t i = 0; i < q->count; i++) {
            free(q->pieces[i].file);
            free(q->pieces[i].hash);
        }
    free(q->pieces);
    free(q->frames);
    free(q->path);
    free(q->out);
    free(q->into);
    free(q->same);
    free(q->data.p);
    free(q->meta.p);
    free(q);
}
void *sth_z_result(ZJob *q, int part, int64_t *n) {
    if (!part) {
        *n = strlen(q->error);
        return q->error;
    }
    ZBuf *b = part == 1 ? &q->meta : &q->data;
    *n = part == 2 && (!q->has_data || q->error[0]) ? -1 : (int64_t)b->n;
    return *n > 0 ? b->p : NULL;
}
static int z_config(ZJob *q, void *c, ZScratch *cache, int level, int window, int checksum) {
    if (!c || !z_ok(q, ZSTD_CCtx_reset(c, Z_SESSION)))
        return 0;
    if (cache && cache->configured && cache->level == level && cache->window == window && cache->checksum == checksum)
        return 1;
    // A failed setter can leave earlier parameters changed.
    if (cache)
        cache->configured = 0;
    if (!z_ok(q, ZSTD_CCtx_setParameter(c, Z_LEVEL, level)) ||
        !z_ok(q, ZSTD_CCtx_setParameter(c, Z_WINDOW, window)) ||
        !z_ok(q, ZSTD_CCtx_setParameter(c, Z_CHECKSUM, checksum)))
        return 0;
    if (cache) {
        cache->level = level;
        cache->window = window;
        cache->checksum = checksum;
        cache->configured = 1;
    }
    return 1;
}
static void *z_encoder(ZJob *q, int level, int window, int checksum) {
    ZScratch *s = z_scratch();
    if (s && !s->c)
        s->c = ZSTD_createCCtx();
    if (!s || !z_config(q, s->c, s, level, window, checksum)) {
        z_fail(q, "cannot initialize encoder");
        return NULL;
    }
    return s->c;
}
static void *z_decoder(ZJob *q) {
    ZScratch *s = z_scratch();
    if (s && !s->d)
        s->d = ZSTD_createDCtx();
    if (!s || !s->d || !z_ok(q, ZSTD_DCtx_reset(s->d, Z_SESSION))) {
        z_fail(q, "cannot initialize decoder");
        return NULL;
    }
    return s->d;
}
typedef struct {
    void *ctx;
    ZBuf pending;
    size_t pos;
    int whole;
} ZRead;
static void z_decode(ZJob *q, ZRead *r, const uint8_t *src, size_t n) {
    ZBuf *p = &r->pending, *b = &q->data;
    if (p->n > r->pos) {
        if (n) {
            memmove(p->p, p->p + r->pos, p->n - r->pos);
            p->n -= r->pos;
            r->pos = 0;
            if (!z_room(q, p, p->n + n, INT_MAX))
                return;
            memcpy(p->p + p->n, src, n);
            p->n += n;
        }
        src = p->p + r->pos;
        n = p->n - r->pos;
    }
    size_t ceiling = q->most == SIZE_MAX ? SIZE_MAX : q->most + 1;
    if (q->chunk && q->chunk < ceiling)
        ceiling = q->chunk;
    ZIn in = {src, n, 0};
    int more = 0;
    for (;;) {
        size_t step = ceiling - b->n;
        if (step > 131072)
            step = 131072;
        if (!z_room(q, b, b->n + step, ceiling))
            return;
        ZOut out = {b->p + b->n, step, 0};
        size_t before = in.pos;
        size_t hint = ZSTD_decompressStream(r->ctx, &out, &in);
        if (!z_ok(q, hint))
            return;
        b->n += out.pos;
        if (b->n > q->most) {
            z_fail(q, "more than %zu bytes unpacked", q->most);
            return;
        }
        if (out.pos || in.pos != before || !hint)
            r->whole = !hint;
        if (q->chunk && b->n == q->chunk) {
            more = in.pos < n || (hint && out.pos == step);
            break;
        }
        if (in.pos == n && (!hint || out.pos < step))
            break;
    }
    if (in.pos == n) {
        p->n = r->pos = 0;
    } else if (p->n)
        r->pos += in.pos;
    else {
        if (!z_room(q, p, n - in.pos, INT_MAX))
            return;
        memcpy(p->p, src + in.pos, n - in.pos);
        p->n = n - in.pos;
    }
    q->has_data = 1;
    if (q->chunk)
        z_meta(q, "{\"whole\":%s,\"more\":%s}", r->whole ? "true" : "false", more ? "true" : "false");
    else
        z_meta(q, "{\"whole\":%s}", r->whole ? "true" : "false");
}

// Git blob ids and transcript digests share the block buffering and padding.
// Reuse the shim's SHA-256 compression function.
typedef struct {
    uint32_t h[8];
    uint64_t len;
    uint8_t buf[64];
    int sha1;
} ZHash;
static ZHash z_hash(int sha1) {
    if (sha1)
        return (ZHash){.h = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0}, .sha1 = 1};
    return (ZHash){
        .h = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19}};
}
static uint32_t z_rol(uint32_t v, int n) { return (v << n) | (v >> (32 - n)); }
static void z_block(ZHash *s, const uint8_t *p) {
    uint32_t *h = s->h;
    if (!s->sha1) {
        sth_sha256_block(h, p);
        return;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], w[80];
    for (int i = 0; i < 16; i++, p += 4)
        w[i] = (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
    for (int i = 16; i < 80; i++)
        w[i] = z_rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    for (int i = 0; i < 80; i++) {
        uint32_t f = i < 20   ? ((b & c) | (~b & d)) + 0x5a827999
                     : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1
                     : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
                              : (b ^ c ^ d) + 0xca62c1d6;
        uint32_t t = z_rol(a, 5) + f + e + w[i];
        e = d;
        d = c;
        c = z_rol(b, 30);
        b = a;
        a = t;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
}
#if defined(__x86_64__) && (defined(__GNUC__) || defined(__clang__))
#include <cpuid.h>
#include <immintrin.h>
// Query CPUID directly: Zig's compiler-rt has no GCC __cpu_model.
// Use the same SHA extensions as the shell when the processor has them.
static int z_sha_available(void) {
    static _Thread_local int supported;
    if (!supported) {
        unsigned a, b, c, d;
        supported = __get_cpuid(1, &a, &b, &c, &d) && (c & bit_SSSE3) && __get_cpuid_count(7, 0, &a, &b, &c, &d) &&
                            (b & (1u << 29))
                        ? 1
                        : -1;
    }
    return supported > 0;
}
__attribute__((target("sha,ssse3"))) static void z_sha_blocks(ZHash *s, const uint8_t *p, size_t count) {
    uint32_t *h = s->h;
    if (s->sha1) {
        // SHA1RNDS4 takes A..D in descending lanes, E added to the first word.
        __m128i abcd = _mm_set_epi32(h[0], h[1], h[2], h[3]), e = _mm_set_epi32(h[4], 0, 0, 0);
        const __m128i swap = _mm_set_epi8(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
        for (; count; count--, p += 64) {
            __m128i saved = abcd, old_e = e, words[4];
#pragma GCC unroll 20
            for (int i = 0; i < 20; i++) {
                int j = i & 3;
                if (i < 4)
                    words[j] = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + i * 16)), swap);
                else {
                    __m128i x = _mm_sha1msg1_epu32(words[j], words[(j + 1) & 3]);
                    words[j] = _mm_sha1msg2_epu32(_mm_xor_si128(x, words[(j + 2) & 3]), words[(j + 3) & 3]);
                }
                __m128i msg = i ? _mm_sha1nexte_epu32(e, words[j]) : _mm_add_epi32(e, words[j]);
                e = abcd;
                if (i < 5)
                    abcd = _mm_sha1rnds4_epu32(abcd, msg, 0);
                else if (i < 10)
                    abcd = _mm_sha1rnds4_epu32(abcd, msg, 1);
                else if (i < 15)
                    abcd = _mm_sha1rnds4_epu32(abcd, msg, 2);
                else
                    abcd = _mm_sha1rnds4_epu32(abcd, msg, 3);
            }
            e = _mm_sha1nexte_epu32(e, old_e);
            abcd = _mm_add_epi32(abcd, saved);
        }
        _mm_storeu_si128((__m128i *)h, _mm_shuffle_epi32(abcd, 27));
        h[4] = (uint32_t)_mm_cvtsi128_si32(_mm_srli_si128(e, 12));
    } else {
        // Each SHA256RNDS2 updates C,D,G,H, then the two halves trade places.
        __m128i abef = _mm_set_epi32(h[0], h[1], h[4], h[5]), cdgh = _mm_set_epi32(h[2], h[3], h[6], h[7]);
        const __m128i swap = _mm_set_epi8(12, 13, 14, 15, 8, 9, 10, 11, 4, 5, 6, 7, 0, 1, 2, 3);
        for (; count; count--, p += 64) {
            __m128i first = abef, second = cdgh, words[4];
#pragma GCC unroll 16
            for (int i = 0; i < 16; i++) {
                int j = i & 3;
                if (i < 4)
                    words[j] = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + i * 16)), swap);
                else {
                    __m128i x = _mm_sha256msg1_epu32(words[j], words[(j + 1) & 3]);
                    __m128i y = _mm_alignr_epi8(words[(j + 3) & 3], words[(j + 2) & 3], 4);
                    words[j] = _mm_sha256msg2_epu32(_mm_add_epi32(x, y), words[(j + 3) & 3]);
                }
                __m128i wk = _mm_add_epi32(words[j], _mm_loadu_si128((const __m128i *)(sth_sha256_k + 4 * i)));
                cdgh = _mm_sha256rnds2_epu32(cdgh, abef, wk);
                abef = _mm_sha256rnds2_epu32(abef, cdgh, _mm_srli_si128(wk, 8));
            }
            abef = _mm_add_epi32(first, abef);
            cdgh = _mm_add_epi32(second, cdgh);
        }
        abef = _mm_shuffle_epi32(abef, 27);
        cdgh = _mm_shuffle_epi32(cdgh, 27);
        _mm_storeu_si128((__m128i *)h, _mm_unpacklo_epi64(abef, cdgh));
        _mm_storeu_si128((__m128i *)(h + 4), _mm_unpackhi_epi64(abef, cdgh));
    }
}
#endif
static void z_hash_add(ZHash *s, const void *bytes, size_t n) {
    const uint8_t *p = bytes;
    size_t used = s->len % 64;
    s->len += n;
    if (used && n) {
        size_t take = 64 - used;
        if (take > n)
            take = n;
        memcpy(s->buf + used, p, take);
        p += take;
        n -= take;
        if (used + take == 64)
            z_block(s, s->buf);
    }
#if defined(__x86_64__) && (defined(__GNUC__) || defined(__clang__))
    if (n >= 64 && z_sha_available()) {
        z_sha_blocks(s, p, n / 64);
        p += n - n % 64;
        n %= 64;
    }
#endif
    while (n >= 64) {
        z_block(s, p);
        p += 64;
        n -= 64;
    }
    if (n)
        memcpy(s->buf, p, n);
}
static void z_hex(ZHash *s, char *hex) {
    uint8_t pad[128] = {128};
    size_t n = 64 - (s->len % 64);
    if (n < 9)
        n += 64;
    for (int i = 0; i < 8; i++)
        pad[n - 1 - i] = (uint8_t)((s->len * 8) >> (8 * i));
    z_hash_add(s, pad, n);
    for (int i = 0; i < (s->sha1 ? 5 : 8); i++)
        snprintf(hex + 8 * i, 9, "%08" PRIx32, s->h[i]);
}
#ifdef _WIN32
static wchar_t *z_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    wchar_t *p = n ? malloc(n * sizeof *p) : NULL;
    if (p)
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, p, n);
    return p;
}
#define z_seek _fseeki64
#define z_sync(f) _commit(_fileno(f))
#else
#define z_seek fseeko
#define z_sync(f) fsync(fileno(f))
#endif
static FILE *z_file(ZJob *q, const char *path, int write_mode) {
    if (!path) {
        z_fail(q, "path is required");
        return NULL;
    }
    FILE *f = NULL;
#ifdef _WIN32
    wchar_t *p = z_wide(path);
    if (p)
        f = _wfopen(p, write_mode ? L"wb" : L"rb");
    free(p);
#else
    if (write_mode) {
        int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
        if (fd >= 0) {
            if (!fchmod(fd, 0600))
                f = fdopen(fd, "wb");
            if (!f)
                close(fd);
        }
    } else
        f = fopen(path, "rb");
#endif
    if (!f)
        z_fail(q, "%s: %s", path, strerror(errno));
    return f;
}
static int z_write(ZJob *q, FILE *f, const void *p, size_t n) {
    return !n || fwrite(p, 1, n, f) == n || z_fail(q, "%s", strerror(errno));
}
static void z_close(ZJob *q, FILE *f) {
    if (f && fclose(f))
        z_fail(q, "%s", strerror(errno));
}
static int z_regular(const ZPiece *p, uint8_t *buf) {
    if (p->off > p->size || p->len > p->size - p->off)
        return 0;
#ifdef _WIN32
    wchar_t *name = z_wide(p->file);
    if (!name)
        return 0;
    HANDLE h = CreateFileW(name, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(name);
    if (h == INVALID_HANDLE_VALUE)
        return 0;
    BY_HANDLE_FILE_INFORMATION info;
    LARGE_INTEGER len, at;
    at.QuadPart = p->off;
    DWORD got = 0;
    int ok = GetFileType(h) == FILE_TYPE_DISK && GetFileInformationByHandle(h, &info) &&
             !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
             GetFileSizeEx(h, &len) && (size_t)len.QuadPart == p->size && SetFilePointerEx(h, at, NULL, FILE_BEGIN) &&
             ReadFile(h, buf, (DWORD)p->len, &got, NULL) && got == p->len;
    CloseHandle(h);
    return ok;
#else
    struct stat st;
    if (lstat(p->file, &st) || !S_ISREG(st.st_mode) || (size_t)st.st_size != p->size)
        return 0;
    int fd = open(p->file, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return 0;
    int ok = !fstat(fd, &st) && S_ISREG(st.st_mode) && (size_t)st.st_size == p->size;
    for (size_t done = 0; ok && done < p->len;) {
        ssize_t got = pread(fd, buf + done, p->len - done, (off_t)(p->off + done));
        if (got < 0 && errno == EINTR)
            continue;
        if (got <= 0)
            ok = 0;
        else
            done += got;
    }
    close(fd);
    return ok;
#endif
}
static int z_link(const ZPiece *p, uint8_t *buf) {
    if (p->off || !p->len)
        return 0;
#ifdef _WIN32
    wchar_t *name = z_wide(p->file);
    if (!name)
        return 0;
    HANDLE h = CreateFileW(name, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                           FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(name);
    if (h == INVALID_HANDLE_VALUE)
        return 0;
    struct {
        DWORD tag;
        WORD length, reserved, sub, sub_len, print, print_len;
        DWORD flags;
        WCHAR text[8192];
    } r;
    DWORD n = 0;
    int ok = DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, NULL, 0, &r, sizeof r, &n, NULL);
    CloseHandle(h);
    if (!ok || r.tag != IO_REPARSE_TAG_SYMLINK || 20u + r.sub + r.sub_len > n)
        return 0;
    const wchar_t *s = r.text + r.sub / 2;
    int count = r.sub_len / 2;
    if (count >= 4 && !wcsncmp(s, L"\\??\\", 4)) {
        s += 4;
        count -= 4;
    }
    return WideCharToMultiByte(CP_UTF8, 0, s, count, (char *)buf, (int)p->len, NULL, NULL) == (int)p->len;
#else
    char raw[65536];
    ssize_t got = readlink(p->file, raw, sizeof raw);
    if (got <= 0 || (size_t)got >= sizeof raw)
        return 0;
    // As String::from_utf8_lossy, replace a maximal invalid prefix once.
    size_t used = 0;
    for (size_t i = 0; i < (size_t)got;) {
        unsigned c = (unsigned char)raw[i];
        size_t need = c < 128 ? 1 : c < 194 ? 0 : c < 224 ? 2 : c < 240 ? 3 : c <= 244 ? 4 : 0;
        size_t j = 1;
        while (j < need && i + j < (size_t)got) {
            unsigned b = (unsigned char)raw[i + j];
            if (b < 128 || b > 191)
                break;
            if (j == 1 &&
                ((c == 224 && b < 160) || (c == 237 && b >= 160) || (c == 240 && b < 144) || (c == 244 && b >= 144)))
                break;
            j++;
        }
        size_t take = j == need ? j : 3;
        if (used + take > p->len)
            return 0;
        memcpy(buf + used, j == need ? raw + i : "\xef\xbf\xbd", take);
        used += take;
        i += j;
    }
    return used == p->len;
#endif
}
typedef struct ZBlob {
    struct ZBlob *next;
    char *file;
    ZHash hash;
    size_t off;
} ZBlob;
static void z_blob_start(ZHash *h, size_t size) {
    char prefix[48];
    int n = snprintf(prefix, sizeof prefix, "blob %zu", size);
    *h = z_hash(1);
    z_hash_add(h, prefix, (size_t)n + 1);
}
static int z_blob(ZJob *q, ZBlob **head, ZPiece *p, uint8_t *data) {
    char digest[41];
    if (p->link) {
        if (!z_link(p, data))
            return 0;
        ZHash h;
        z_blob_start(&h, p->len);
        z_hash_add(&h, data, p->len);
        z_hex(&h, digest);
        return !strcmp(digest, p->hash);
    }
    if (!z_regular(p, data))
        return 0;
    ZBlob **at = head;
    while (*at && strcmp((*at)->file, p->file))
        at = &(*at)->next;
    ZBlob *b = *at;
    // A suffix replayed after completion no longer has an entry.
    if (!b) {
        if (p->off)
            return 1;
        b = calloc(1, sizeof *b);
        if (!b || !(b->file = strdup(p->file))) {
            free(b);
            return z_fail(q, "out of memory");
        }
        *at = b;
        z_blob_start(&b->hash, p->size);
    }
    if (p->off > b->off)
        return 0;
    if (p->off == b->off) {
        z_hash_add(&b->hash, data, p->len);
        b->off += p->len;
    }
    if (b->off != p->size)
        return 1;
    *at = b->next;
    z_hex(&b->hash, digest);
    free(b->file);
    free(b);
    return !strcmp(digest, p->hash);
}
static FILE *z_temp(ZJob *q, char **tmp) {
    size_t n = strlen(q->out) + 64;
    char *name = malloc(n);
    if (!name) {
        z_fail(q, "out of memory");
        return NULL;
    }
    FILE *f = NULL;
#ifdef _WIN32
    static volatile LONG serial;
    for (int i = 0; i < 64; i++) {
        snprintf(name, n, "%s.tmp.%lu.%ld", q->out, GetCurrentProcessId(), InterlockedIncrement(&serial));
        wchar_t *w = z_wide(name);
        if (!w)
            break;
        f = _wfopen(w, L"wbx");
        free(w);
        if (f || errno != EEXIST)
            break;
    }
#else
    snprintf(name, n, "%s.XXXXXX", q->out);
    int fd = mkstemp(name);
    if (fd >= 0) {
        if (!fchmod(fd, 0600))
            f = fdopen(fd, "wb");
        if (!f) {
            close(fd);
            unlink(name);
        }
    }
#endif
    if (!f) {
        free(name);
        z_fail(q, "cannot create temporary output: %s", strerror(errno));
        return NULL;
    }
    *tmp = name;
    return f;
}
static void z_publish(ZJob *q, char *tmp, int publish) {
#ifdef _WIN32
    wchar_t *from = z_wide(tmp), *to = z_wide(q->out);
    if (publish && (!from || !to || !MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING)))
        z_fail(q, "cannot publish packed file");
    if (from && (!publish || q->error[0]))
        DeleteFileW(from);
    free(from);
    free(to);
#else
    if (publish && rename(tmp, q->out))
        z_fail(q, "rename: %s", strerror(errno));
    if (!publish || q->error[0])
        unlink(tmp);
#endif
    free(tmp);
}
static int z_encode(ZJob *q, void *c, const void *src, size_t n, int end, FILE *file) {
    ZIn in = {src, n, 0};
    ZBuf *b = &q->data;
    size_t step = ZSTD_CStreamOutSize();
    for (;;) {
        size_t at = file ? 0 : b->n;
        if (!z_room(q, b, at + step, INT_MAX))
            return 0;
        ZOut out = {b->p + at, step, 0};
        size_t left = ZSTD_compressStream2(c, &out, &in, end);
        if (!z_ok(q, left) || (file && !z_write(q, file, b->p, out.pos)))
            return 0;
        b->n += out.pos;
        if (in.pos == n && (end == Z_CONTINUE || !left))
            return 1;
    }
}
static void z_pack(ZJob *q, ZBlob **ids) {
    if (!q->out || !q->has_pieces) {
        z_fail(q, "out and pieces are required");
        return;
    }
    void *c = z_encoder(q, q->level, 0, 0);
    if (!c)
        return;
    char *tmp = NULL;
    FILE *file = z_temp(q, &tmp);
    if (!file)
        return;
    ZBuf buf = {0};
    size_t i = 0;
    for (; i < q->count; i++) {
        ZPiece *p = &q->pieces[i];
        if (!z_room(q, &buf, p->len ? p->len : 1, INT_MAX))
            break;
        if (!z_blob(q, ids, p, buf.p)) {
            z_meta(q, "{\"changed\":%zu}", i);
            break;
        }
        if (!z_encode(q, c, buf.p, p->len, Z_CONTINUE, file))
            break;
        buf.n += p->len;
    }
    if (i == q->count && z_encode(q, c, NULL, 0, Z_END, file))
        z_meta(q, "{\"raw\":%zu,\"packed\":%zu}", buf.n, q->data.n);
    free(buf.p);
    z_close(q, file);
    z_publish(q, tmp, i == q->count && !q->error[0]);
}

// One stream reader for whole archives and individually bounded frame ranges.
// Keep the input and output allocations across seeks. Fill the output block
// before comparing so "shortened" wins over a mismatch within a short read.
typedef struct {
    ZJob *q;
    FILE *source, *dest, *same;
    void *decoder, *encoder;
    ZBuf held, encoded;
    uint8_t *input, *output, *compare;
    size_t total, frames, input_size;
    ZHash hash;
} ZArchive;
static int z_segment(ZArchive *a, const uint8_t *src, size_t n) {
    ZJob *q = a->q;
    ZBuf *b = &a->encoded;
    if (!z_room(q, b, ZSTD_compressBound(n), INT_MAX))
        return 0;
    size_t size = ZSTD_compress2(a->encoder, b->p, b->cap, src, n);
    if (!z_ok(q, size) || !z_write(q, a->dest, b->p, size))
        return 0;
    return z_meta(q, "%s[%zu,%zu]", a->frames++ ? "," : "", size, n);
}
static int z_accept(ZArchive *a, const uint8_t *src, size_t n) {
    ZJob *q = a->q;
    if (a->encoder) {
        ZBuf *b = &a->held;
        if (!z_room(q, b, b->n + n, INT_MAX))
            return 0;
        memcpy(b->p + b->n, src, n);
        b->n += n;
        size_t pos = 0;
        while (b->n - pos > q->segment) {
            size_t cut = q->segment;
            while (cut && b->p[pos + cut - 1] != '\n')
                cut--;
            if (!cut)
                cut = q->segment;
            if (!z_segment(a, b->p + pos, cut))
                return 0;
            pos += cut;
        }
        if (pos) {
            b->n -= pos;
            memmove(b->p, b->p + pos, b->n);
        }
        return 1;
    }
    a->total += n;
    z_hash_add(&a->hash, src, n);
    if (a->dest && !z_write(q, a->dest, src, n))
        return 0;
    if (a->same) {
        size_t got = fread(a->compare, 1, n, a->same);
        if (ferror(a->same))
            return z_fail(q, "%s", strerror(errno));
        if (got < n || memcmp(src, a->compare, n)) {
            z_meta(q, "{\"differs\":\"%s\"}", got < n ? "shortened" : "changed");
            return 0;
        }
    }
    return 1;
}
static int z_read_frames(ZArchive *a, const ZFrame *frame) {
    ZJob *q = a->q;
    size_t before = a->total;
    size_t block = a->encoder ? 1048576 : 262144;
    if (frame && z_seek(a->source, (int64_t)frame->at, SEEK_SET))
        return z_fail(q, "%s", strerror(errno));
    if (!z_ok(q, ZSTD_DCtx_reset(a->decoder, Z_SESSION)))
        return 0;
    size_t left = frame ? frame->packed : SIZE_MAX;
    size_t hint = 1, seen = 0;
    ZOut out = {a->output, block, 0};
    while (left) {
        size_t want = left < a->input_size ? left : a->input_size;
        size_t n = fread(a->input, 1, want, a->source);
        if (ferror(a->source))
            return z_fail(q, "%s", strerror(errno));
        if (!n)
            break;
        left -= n;
        seen += n;
        ZIn in = {a->input, n, 0};
        for (;;) {
            hint = ZSTD_decompressStream(a->decoder, &out, &in);
            if (!z_ok(q, hint))
                return 0;
            int full = out.pos == block;
            if (full) {
                if (!z_accept(a, out.dst, block))
                    return 0;
                out.pos = 0;
            }
            if (!hint && frame && (left || in.pos < n))
                return z_fail(q, "a put-away transcript frame has trailing bytes");
            if (in.pos == n && (!hint || !full))
                break;
        }
    }
    if (!seen)
        return z_fail(q, "no zstd frame");
    if (hint)
        return z_fail(q, "incomplete frame");
    if (out.pos && !z_accept(a, out.dst, out.pos))
        return 0;
    if (frame && a->total - before != frame->raw)
        return z_fail(q, "a put-away transcript frame has the wrong size");
    return 1;
}
static void z_archive_run(ZArchive *a, int segments) {
    ZJob *q = a->q;
    if (segments && !q->segment) {
        z_fail(q, "segment is required");
        return;
    }
    if (!(a->source = z_file(q, q->path, 0)))
        return;
    if (segments) {
        if (!(a->dest = z_file(q, q->out, 1)) || !(a->encoder = z_encoder(q, 3, 0, 1)))
            return;
        z_meta(q, "{\"frames\":[");
    } else {
        if (q->into && !(a->dest = z_file(q, q->into, 1)))
            return;
        if (q->same && !(a->same = z_file(q, q->same, 0)))
            return;
    }
    a->output = malloc(segments ? 1048576 : 262144);
    a->input_size = segments ? 1048576 : ZSTD_DStreamOutSize();
    if (!segments || q->unzstd)
        a->input = malloc(a->input_size);
    if (a->same)
        a->compare = malloc(262144);
    if (!a->output || ((!segments || q->unzstd) && !a->input) || (a->same && !a->compare)) {
        z_fail(q, "out of memory");
        return;
    }
    if (segments && !q->unzstd) {
        size_t n;
        while ((n = fread(a->output, 1, 1048576, a->source)))
            if (!z_accept(a, a->output, n))
                return;
        if (ferror(a->source)) {
            z_fail(q, "%s", strerror(errno));
            return;
        }
    } else {
        if (!(a->decoder = z_decoder(q)))
            return;
        if (!segments && q->has_frames) {
            for (size_t i = 0; i < q->count; i++)
                if (!z_read_frames(a, &q->frames[i]))
                    return;
        } else if (!z_read_frames(a, NULL))
            return;
    }
    if (segments) {
        if (a->held.n || !a->frames)
            z_segment(a, a->held.p, a->held.n);
        z_meta(q, "]}");
        return;
    }
    if (a->same) {
        if (fgetc(a->same) != EOF) {
            z_meta(q, "{\"differs\":\"changed\"}");
            return;
        }
        if (ferror(a->same)) {
            z_fail(q, "%s", strerror(errno));
            return;
        }
    }
    if (a->dest && (fflush(a->dest) || z_sync(a->dest))) {
        z_fail(q, "%s", strerror(errno));
        return;
    }
    char hex[65];
    z_hex(&a->hash, hex);
    z_meta(q, "{\"size\":%zu,\"sha256\":\"%s\"}", a->total, hex);
}
static void z_archive(ZJob *q, int segments) {
    ZArchive a = {.q = q, .hash = z_hash(0)};
    z_archive_run(&a, segments);
    z_close(q, a.source);
    z_close(q, a.dest);
    z_close(q, a.same);
    free(a.held.p);
    free(a.encoded.p);
    free(a.input);
    free(a.output);
    free(a.compare);
}
static void z_unpack(ZJob *q) {
    if (!q->has_most) {
        z_fail(q, "most is required");
        return;
    }
    ZRead r = {.ctx = z_decoder(q)};
    if (!r.ctx)
        return;
    ZBuf packed = {0};
    if (q->path) {
        FILE *f = z_file(q, q->path, 0);
        if (!f)
            return;
        while (z_room(q, &packed, packed.n + 131072, INT_MAX)) {
            size_t n = fread(packed.p + packed.n, 1, 131072, f);
            packed.n += n;
            if (n < 131072)
                break;
        }
        if (ferror(f))
            z_fail(q, "%s", strerror(errno));
        z_close(q, f);
        if (!q->error[0])
            z_decode(q, &r, packed.p, packed.n);
        free(packed.p);
    } else
        z_decode(q, &r, q->src, q->n);
    free(r.pending.p);
    if (!r.whole)
        z_fail(q, "incomplete frame");
    q->meta.n = 0;
    z_meta(q, "{}");
}

// Lookups pin their stream until the call ends. Close unlinks first, so it
// never waits for a slow writer and a stale id cannot name another stream.
typedef struct ZHandle {
    struct ZHandle *next;
    uint64_t id;
    int priv, refs;
    sth_lock_t lock;
    void *encoder;
    ZRead read;
    ZBlob *ids;
} ZHandle;
static ZHandle *z_handles;
static uint64_t z_id;
static sth_lock_t z_guard = STH_LOCK_INIT;
static void z_drop(ZHandle *h) {
    sth_lock(&z_guard);
    int last = !--h->refs;
    sth_unlock(&z_guard);
    if (!last)
        return;
    ZSTD_freeCCtx(h->encoder);
    ZSTD_freeDCtx(h->read.ctx);
    free(h->read.pending.p);
    while (h->ids) {
        ZBlob *b = h->ids;
        h->ids = b->next;
        free(b->file);
        free(b);
    }
#ifndef _WIN32
    pthread_mutex_destroy(&h->lock);
#endif
    free(h);
}
static void z_open(ZJob *q) {
    ZHandle *h = calloc(1, sizeof *h);
    if (!h) {
        z_fail(q, "out of memory");
        return;
    }
#ifndef _WIN32
    if (pthread_mutex_init(&h->lock, NULL)) {
        free(h);
        z_fail(q, "cannot initialize lock");
        return;
    }
#endif
    h->refs = 1;
    h->priv = q->priv;
    if (!strcmp(q->op, "zstd.stream")) {
        h->encoder = ZSTD_createCCtx();
        if (!z_config(q, h->encoder, NULL, q->level, q->window, 0)) {
            z_fail(q, "cannot initialize encoder");
            z_drop(h);
            return;
        }
    } else if (!strcmp(q->op, "zstd.open")) {
        h->read.ctx = ZSTD_createDCtx();
        h->read.whole = 1;
        if (!h->read.ctx) {
            z_fail(q, "cannot initialize decoder");
            z_drop(h);
            return;
        }
    }
    sth_lock(&z_guard);
    h->id = ++z_id;
    if (z_meta(q, "{\"id\":%" PRIu64 "}", h->id)) {
        h->next = z_handles;
        z_handles = h;
        h = NULL;
    }
    sth_unlock(&z_guard);
    if (h)
        z_drop(h);
}
static void z_handle(ZJob *q) {
    if (!q->id) {
        z_fail(q, "id is required");
        return;
    }
    int closing = !strcmp(q->op, "pack.close") || !strcmp(q->op, "zstd.close");
    sth_lock(&z_guard);
    ZHandle **at = &z_handles;
    while (*at && ((*at)->id != q->id || (*at)->priv != q->priv))
        at = &(*at)->next;
    ZHandle *h = *at;
    if (h) {
        if (closing)
            *at = h->next;
        else
            h->refs++;
    }
    sth_unlock(&z_guard);
    if (closing) {
        if (h)
            z_drop(h);
        z_meta(q, "{}");
        return;
    }
    if (!h) {
        z_fail(q, "no handle %" PRIu64, q->id);
        return;
    }
    sth_lock(&h->lock);
    if (!strcmp(q->op, "zstd.pack")) {
        if (h->encoder || h->read.ctx)
            z_fail(q, "not a pack");
        else
            z_pack(q, &h->ids);
    } else if (h->encoder) {
        q->has_data = 1;
        // Feed the bytes before finishing, as a raw streaming encoder does.
        // A single end directive with data would pledge the content size.
        if (!q->n || z_encode(q, h->encoder, q->src, q->n, Z_CONTINUE, NULL))
            z_encode(q, h->encoder, NULL, 0, q->finish ? Z_END : Z_FLUSH, NULL);
        z_meta(q, "{}");
    } else if (h->read.ctx)
        z_decode(q, &h->read, q->src, q->n);
    else
        z_fail(q, "not a zstd stream");
    sth_unlock(&h->lock);
    z_drop(h);
}
static void z_execute(ZJob *q) {
    if (q->error[0])
        return;
    if (!strcmp(q->op, "zstd.compress")) {
        void *c = z_encoder(q, q->level, q->window, 0);
        if (!c)
            return;
        if (!z_room(q, &q->data, ZSTD_compressBound(q->n), INT_MAX))
            return;
        size_t n = ZSTD_compress2(c, q->data.p, q->data.cap, q->src, q->n);
        if (z_ok(q, n)) {
            q->data.n = n;
            q->has_data = 1;
            z_meta(q, "{}");
        }
    } else if (!strcmp(q->op, "zstd.unpack"))
        z_unpack(q);
    else if (!strcmp(q->op, "zstd.segments"))
        z_archive(q, 1);
    else if (!strcmp(q->op, "zstd.check"))
        z_archive(q, 0);
    else if (!strcmp(q->op, "pack.open") || !strcmp(q->op, "zstd.open") || !strcmp(q->op, "zstd.stream"))
        z_open(q);
    else
        z_handle(q);
}
void sth_z_run(ZJob *q, const uint8_t *data, int size, int priv) {
    if (!priv && !shell_enter()) {
        z_fail(q, "station stopping");
        return;
    }
    q->src = data;
    q->n = size;
    q->priv = priv;
    z_execute(q);
    if (!priv)
        shell_leave();
}

// FIFO keeps pushes ordered. g_in_flight covers each job through delivery,
// including jobs still queued. Stop invalidates the generation before waiting.
static sth_lock_t z_mutex = STH_LOCK_INIT;
static sth_cond_t z_ready = STH_COND_INIT;
static ZJob *z_first, *z_last;
static size_t z_bytes, z_jobs;
static int z_running, z_stop;
#ifdef _WIN32
static HANDLE z_thread;
static DWORD WINAPI z_worker(void *arg)
#else
static pthread_t z_thread;
static void *z_worker(void *arg)
#endif
{
    (void)arg;
    for (;;) {
        sth_lock(&z_mutex);
        while (!z_first && !z_stop)
            sth_cond_wait(&z_ready, &z_mutex);
        if (z_stop) {
            sth_unlock(&z_mutex);
            return 0;
        }
        ZJob *q = z_first;
        z_first = q->next;
        if (!z_first)
            z_last = NULL;
        z_jobs--;
        z_bytes -= q->n;
        sth_unlock(&z_mutex);
        sth_lock(&g_lock);
        int live = q->gen == g_gen && !g_stopping;
        sth_unlock(&g_lock);
        if (live) {
            z_execute(q);
            int ok = !q->error[0];
            shell_completed((void *)q->gen, q->call, q->meta.p, ok ? q->meta.n : 0, (const uint8_t *)q->error,
                            strlen(q->error), q->data.p, ok && q->has_data ? q->data.n : 0, ok && q->has_data);
        }
        free((void *)q->src);
        sth_z_free(q);
        shell_leave();
    }
}
void sth_z_submit(ZJob *q, int64_t id, const uint8_t *data, int size) {
    int entered = shell_enter() != NULL;
    if (entered) {
        sth_lock(&g_lock);
        q->gen = g_gen;
        sth_unlock(&g_lock);
        q->call = id;
        q->n = size;
        sth_lock(&z_mutex);
        if (!z_running) {
#ifdef _WIN32
            z_thread = CreateThread(NULL, 0, z_worker, NULL, 0, NULL);
            z_running = z_thread != NULL;
#else
            z_running = pthread_create(&z_thread, NULL, z_worker, NULL) == 0;
#endif
        }
        // A close carries no input. Always admit it so overload cannot leak a handle.
        int close_op = !strcmp(q->op, "zstd.close") || !strcmp(q->op, "pack.close");
        if (!z_running || ((!close_op || size) && (z_jobs >= 1024 || z_bytes + q->n > 256u * 1024 * 1024)))
            z_fail(q, "zstd worker busy");
        if (size && !q->error[0]) {
            void *copy = malloc(size);
            if (!copy)
                z_fail(q, "out of memory");
            else {
                memcpy(copy, data, size);
                q->src = copy;
            }
        }
        if (!q->error[0]) {
            if (z_last)
                z_last->next = q;
            else
                z_first = q;
            z_last = q;
            z_jobs++;
            z_bytes += size;
            sth_signal(&z_ready);
            sth_unlock(&z_mutex);
            return;
        }
        sth_unlock(&z_mutex);
    } else
        z_fail(q, "no shell");
    shell_completed((void *)q->gen, id, NULL, 0, (const uint8_t *)q->error, strlen(q->error), NULL, 0, 0);
    sth_z_free(q);
    if (entered)
        shell_leave();
}
static void z_shutdown(void) {
    sth_lock(&z_mutex);
    int join = z_running;
    z_stop = 1;
    sth_signal(&z_ready);
    sth_unlock(&z_mutex);
    if (join) {
#ifdef _WIN32
        WaitForSingleObject(z_thread, INFINITE);
        CloseHandle(z_thread);
#else
        pthread_join(z_thread, NULL);
#endif
    }
    z_running = z_stop = 0;
    for (;;) {
        sth_lock(&z_guard);
        ZHandle **at = &z_handles;
        while (*at && (*at)->priv)
            at = &(*at)->next;
        ZHandle *h = *at;
        if (h)
            *at = h->next;
        sth_unlock(&z_guard);
        if (!h)
            break;
        z_drop(h);
    }
}
