package fail.still.watch

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException

/**
 * Click-to-lazy-load image loader backed by `station.file` through the watch core.
 * Keeps a small bounded in-memory LRU cache (~8 MB) of downsampled Bitmaps so
 * already-tapped images re-appear immediately without risking OOM on a watch.
 */
object Images {
    private const val CACHE_KB = 8 * 1024

    private val cache = object : LruCache<String, Bitmap>(CACHE_KB) {
        override fun sizeOf(key: String, value: Bitmap): Int = (value.byteCount / 1024).coerceAtLeast(1)
    }

    private fun key(station: String, sessionKey: String, storedName: String, full: Boolean): String =
        "$station|$sessionKey|$storedName|${if (full) "full" else "thumb"}"

    fun peek(station: String, sessionKey: String, storedName: String, full: Boolean = false): ImageBitmap? =
        cache.get(key(station, sessionKey, storedName, full))?.asImageBitmap()

    suspend fun load(station: String, sessionKey: String, storedName: String, full: Boolean = false): ImageBitmap {
        val k = key(station, sessionKey, storedName, full)
        cache.get(k)?.let { return it.asImageBitmap() }
        val params = JSONObject()
            .put("station", station)
            .put("key", sessionKey)
            .put("name", storedName)
            .put("thumb", !full)
        val result = Core.callBytes("station.file", params)
        val bytes = result.bytes
        if (bytes == null || bytes.isEmpty()) throw IOException(s(R.string.img_empty))
        val maxDim = if (full) 1024 else 480
        val bmp = withContext(Dispatchers.Default) { decodeSampled(bytes, maxDim) }
            ?: throw IOException(s(R.string.img_unsupported))
        cache.put(k, bmp)
        return bmp.asImageBitmap()
    }

    private fun decodeSampled(bytes: ByteArray, maxDim: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val w = bounds.outWidth
        val h = bounds.outHeight
        if (w <= 0 || h <= 0) return null
        var sample = 1
        while (w / (sample * 2) >= maxDim || h / (sample * 2) >= maxDim) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }
}
