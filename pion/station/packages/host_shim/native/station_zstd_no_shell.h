// Only for standalone tests without a shell archive. The codec contract links real zstd.
#include <stdlib.h>
#define UNUSED_ZSTD(name) void ZSTD_##name(void) { abort(); }
UNUSED_ZSTD(createCCtx)
UNUSED_ZSTD(createDCtx)
UNUSED_ZSTD(freeCCtx)
UNUSED_ZSTD(freeDCtx)
UNUSED_ZSTD(CCtx_reset)
UNUSED_ZSTD(DCtx_reset)
UNUSED_ZSTD(CCtx_setParameter)
UNUSED_ZSTD(compress2)
UNUSED_ZSTD(compressStream2)
UNUSED_ZSTD(decompressStream)
UNUSED_ZSTD(isError)
UNUSED_ZSTD(getErrorName)
UNUSED_ZSTD(compressBound)
UNUSED_ZSTD(CStreamOutSize)
UNUSED_ZSTD(DStreamOutSize)
