package fail.still.watch

import android.content.Context
import android.os.Build
import android.util.Log
import com.facebook.soloader.nativeloader.NativeLoader
import com.facebook.soloader.nativeloader.SystemDelegate
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class CoreError(val code: String, message: String) : IOException(message)

class CallResult(val ok: Any?, val bytes: ByteArray?)

/**
 * The still.fail client core on the watch (client/core-ts), using its watch profile (core.ts Profile):
 * the engine under cpp/watch_core.c, one client, the protocol's messages (client/core-ts/src/protocol.ts): calls answered
 * once, topics followed, their values set whole or changed by delta ops (delta.ts).
 */
object Core {
    private const val TAG = "sfwatch"
    private val next = AtomicLong(1)
    private val calls = ConcurrentHashMap<Long, CompletableDeferred<CallResult>>()
    private val topics = ConcurrentHashMap<Long, Topic>()
    private val authLock = Any()
    private var authConn = 0L
    private var authGlobal = 1L
    private val authScopes = HashMap<String, Long>()
    private val authReady = CompletableDeferred<Unit>()
    private val AUTH_EXEMPT = setOf("auth.begin", "auth.complete", "auth.password", "auth.device.begin", "auth.device.poll", "auth.device.cancel")
    @Volatile private var started = false
    private val booting = AtomicBoolean(false)
    private val _ready = MutableStateFlow(false)
    val ready: StateFlow<Boolean> get() = _ready
    private val _bootError = MutableStateFlow<String?>(null)
    val bootError: StateFlow<String?> get() = _bootError

    class Topic internal constructor(val id: Long) {
        internal val flow = MutableStateFlow<Any?>(null)
        internal val err = MutableStateFlow<String?>(null)
        /** The topic's value as the core last said it (JSONObject / JSONArray), null until it has one. */
        val value: StateFlow<Any?> get() = flow
        val error: StateFlow<String?> get() = err
        internal var current: Any? = null

        fun close() {
            if (topics.remove(id) != null) runCatching { send(JSONObject().put("id", id).put("unsubscribe", true)) }
        }
    }

    @JvmStatic private external fun start(script: ByteArray, dir: String, cloud: String, beta: Boolean): Boolean
    @JvmStatic private external fun send(json: ByteArray)

    /** Boot the native core off the main thread so cold-start UI renders immediately. */
    fun startAsync(context: Context, onReady: (() -> Unit)? = null) {
        if (started) {
            _ready.value = true
            onReady?.invoke()
            return
        }
        val app = context.applicationContext
        if (!booting.compareAndSet(false, true)) return
        _bootError.value = null
        Thread({
            try {
                ensure(app)
                onReady?.invoke()
            } catch (t: Throwable) {
                Log.e(TAG, "async core boot failed", t)
                _bootError.value = t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName
                booting.set(false)
            }
        }, "sfwatch-boot").apply {
            isDaemon = true
            start()
        }
    }

    /** The core running, once a process: its bytecode from the APK's assets, its files in the app's own. */
    @Synchronized
    fun ensure(context: Context) {
        if (started) {
            _ready.value = true
            return
        }
        // Hermes answers String's normalize, Intl and the rest in Java through fbjni.
        if (!NativeLoader.isInitialized()) NativeLoader.init(SystemDelegate())
        System.loadLibrary("fbjni")
        System.loadLibrary("watch_core")
        val c = context.applicationContext
        val script = c.assets.open("core.hbc").use { it.readBytes() }
        val dir = java.io.File(c.filesDir, "core").apply { mkdirs() }
        if (!start(script, dir.absolutePath, "https://app.still.fail", false)) throw IOException("the core did not start")
        started = true
        _bootError.value = null
        _ready.value = true
        // what this device is, for the names it is known by (prefs.ts device: an Android app)
        sendDeviceInfo()
        L10n.syncToCore()
    }

    fun sendDeviceInfo() {
        if (!started) return
        val device = JSONObject()
            .put("app", "android")
            .put("build", "0.1.${BuildConfig.VERSION_CODE}")
            .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
            .put("client", "still.fail watch")
            .put("locale", java.util.Locale.getDefault().toLanguageTag())
        fire("client.device", device)
    }

    private fun needsAuth(name: String): Boolean {
        if (name.startsWith("client.") || name.startsWith("prefs.") || name.startsWith("changelog.")) return false
        if (name in AUTH_EXEMPT) return false
        return '.' in name
    }

    private fun callAuth(name: String, params: JSONObject): JSONObject? = synchronized(authLock) {
        if (authConn <= 0L || !needsAuth(name)) return null
        val ws = params.optString("workspace").ifEmpty {
            params.optString("scope").ifEmpty {
                params.optString("station").substringBefore('/', "").ifEmpty { "" }
            }
        }
        val gen = if (ws.isNotEmpty()) maxOf(authGlobal, authScopes[ws] ?: 0L) else authGlobal
        val a = JSONObject().put("conn", authConn).put("authGen", gen)
        if (ws.isNotEmpty()) a.put("workspace", ws)
        val account = params.optString("account")
        if (account.isNotEmpty()) a.put("account", account)
        a
    }

    private fun takeAuth(auth: JSONObject) {
        val conn = auth.optLong("conn", 0L)
        if (conn <= 0L) return
        val becomeReady = synchronized(authLock) {
            if (conn < authConn) return
            val scopes = auth.optJSONObject("scopes")
            if (scopes != null) {
                val same = conn == authConn
                authConn = conn
                val g = auth.optLong("global", 1L).coerceAtLeast(1L)
                if (same) {
                    if (g > authGlobal) authGlobal = g
                } else {
                    authGlobal = g
                    authScopes.clear()
                }
                val keys = scopes.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = scopes.optLong(k, 0L)
                    if (!same || v > (authScopes[k] ?: 0L)) authScopes[k] = v
                }
                true
            } else {
                if (authConn <= 0L) return
                authConn = conn
                val g = auth.optLong("global", 0L)
                if (g > authGlobal) authGlobal = g
                val ws = auth.optString("workspace")
                val ag = auth.optLong("authGen", 0L)
                if (ws.isNotEmpty() && ag > (authScopes[ws] ?: 0L)) authScopes[ws] = ag
                false
            }
        }
        if (becomeReady && !authReady.isCompleted) authReady.complete(Unit)
    }

    /** A call, answered once: its `ok`, or a CoreError. */
    suspend fun call(name: String, params: JSONObject = JSONObject()): Any? = callBytes(name, params).ok

    /** A call that may return binary bytes beside its JSON `ok` (e.g. `station.file`). */
    suspend fun callBytes(name: String, params: JSONObject = JSONObject()): CallResult {
        if (needsAuth(name) && !authReady.isCompleted) authReady.await()
        val id = next.getAndIncrement()
        val answer = CompletableDeferred<CallResult>()
        calls[id] = answer
        val msg = JSONObject().put("id", id).put("call", name).put("params", params)
        callAuth(name, params)?.let { msg.put("auth", it) }
        send(msg)
        return answer.await()
    }

    /** A call whose answer no one waits on. */
    fun fire(name: String, params: JSONObject = JSONObject()) {
        if (!started) return
        val msg = JSONObject().put("id", next.getAndIncrement()).put("call", name).put("params", params)
        callAuth(name, params)?.let { msg.put("auth", it) }
        send(msg)
    }

    /** `topic` (`{topic, …params}`) followed until the Topic is closed. */
    fun subscribe(topic: JSONObject): Topic {
        val t = Topic(next.getAndIncrement())
        topics[t.id] = t
        send(JSONObject().put("id", t.id).put("subscribe", topic))
        return t
    }

    private fun send(m: JSONObject) = send(m.toString().toByteArray(Charsets.UTF_8))

    /** What the core says, on its thread (watch_core.c). */
    @JvmStatic
    fun said(json: ByteArray, bytes: ByteArray?) {
        val m = try {
            JSONObject(String(json, Charsets.UTF_8))
        } catch (e: Exception) {
            Log.w(TAG, "bad json (${json.size}B): $e")
            return
        }
        if (m.has("fatal")) {
            Log.e(TAG, "core: ${m.opt("fatal")}")
            return
        }
        val id = m.optLong("id", -1)
        if (id == 0L) {
            m.optJSONObject("auth")?.let { takeAuth(it) }
            return
        }
        if (m.has("progress")) return
        calls.remove(id)?.let { a ->
            val error = m.optJSONObject("error")
            if (error != null) {
                Log.w(TAG, "call $id: $error")
                a.completeExceptionally(CoreError(error.optString("code"), error.optString("message", error.toString())))
            }
            else a.complete(CallResult(m.opt("ok"), bytes))
            return
        }
        val t = topics[id] ?: return
        synchronized(t) {
            when {
                m.has("value") -> {
                    t.current = m.opt("value")
                    t.err.value = null
                }
                m.has("delta") -> {
                    val ops = m.optJSONArray("delta") ?: return
                    // a copy changed, so what was handed out before stays as it was
                    var v = copy(t.current)
                    for (i in 0 until ops.length()) v = apply(v, ops.optJSONObject(i))
                    t.current = v
                    t.err.value = null
                }
                m.has("error") -> {
                    val e = m.optJSONObject("error")
                    val msg = e?.optString("message")?.ifEmpty { null } ?: m.opt("error")?.toString() ?: "error"
                    Log.w(TAG, "topic $id error: $msg")
                    t.current = null
                    t.err.value = msg
                }
                else -> return
            }
            t.flow.value = t.current
        }
    }

    private fun copy(v: Any?): Any? = when (v) {
        is JSONObject -> JSONObject(v.toString())
        is JSONArray -> JSONArray(v.toString())
        else -> v
    }

    /** One delta op (delta.ts: set, append, remove at a path) applied to `value`. */
    private fun apply(value: Any?, op: JSONObject?): Any? {
        if (op == null) return value
        val path = op.optJSONArray("path")
        val n = path?.length() ?: 0
        if (n == 0) {
            if (op.has("set")) return op.opt("set")
            if (op.has("append") && value is JSONArray) {
                val more = op.optJSONArray("append")
                for (i in 0 until (more?.length() ?: 0)) value.put(more!!.opt(i))
            }
            return if (op.has("remove")) null else value
        }
        var at = value
        for (i in 0 until n - 1) at = step(at, path!!.opt(i))
        val last = path!!.opt(n - 1)
        try {
            when {
                op.has("set") -> when (at) {
                    is JSONObject -> at.put(last.toString(), op.opt("set"))
                    is JSONArray -> at.put((last as Number).toInt(), op.opt("set"))
                }
                op.has("append") -> {
                    val arr = step(at, last)
                    val more = op.optJSONArray("append")
                    if (arr is JSONArray) for (i in 0 until (more?.length() ?: 0)) arr.put(more!!.opt(i))
                }
                op.has("remove") -> when (at) {
                    is JSONObject -> at.remove(last.toString())
                    is JSONArray -> at.remove((last as Number).toInt())
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "a delta not applied: $e")
        }
        return value
    }

    private fun step(at: Any?, key: Any?): Any? = when {
        at is JSONObject -> at.opt(key.toString())
        at is JSONArray && key is Number -> at.opt(key.toInt())
        else -> null
    }
}
