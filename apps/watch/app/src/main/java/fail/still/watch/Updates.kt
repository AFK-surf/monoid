package fail.still.watch

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

data class ReleaseInfo(
    val versionCode: Int,
    val versionName: String,
    val file: String,
    val url: String,
    val sha256: String,
    val size: Long,
    val notes: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("versionCode", versionCode)
        .put("versionName", versionName)
        .put("file", file)
        .put("url", url)
        .put("sha256", sha256)
        .put("size", size)
        .put("notes", notes)

    companion object {
        fun fromJson(o: JSONObject): ReleaseInfo? {
            val code = o.optInt("versionCode", 0)
            val name = o.optString("versionName", "")
            val file = File(o.optString("file", "")).name
            val url = o.optString("url", "")
            val sha = o.optString("sha256", "").lowercase()
            val size = o.optLong("size", 0L)
            if (code <= 0 || name.isEmpty() || file.isEmpty() || !url.startsWith("https://") || sha.length != 64) return null
            return ReleaseInfo(code, name, file, url, sha, size, o.optString("notes", ""))
        }
    }
}

sealed interface UpdateState {
    data object Idle : UpdateState
    data object Checking : UpdateState
    data object UpToDate : UpdateState
    data class Available(val release: ReleaseInfo) : UpdateState
    data class Downloading(val release: ReleaseInfo, val percent: Int) : UpdateState
    data class Ready(val release: ReleaseInfo, val file: File) : UpdateState
    data class NeedPermission(val release: ReleaseInfo, val file: File, val settingsUnavailable: Boolean) : UpdateState
    data class Installing(val release: ReleaseInfo) : UpdateState
    data class Error(val message: String, val release: ReleaseInfo? = null) : UpdateState
}

/**
 * Optional self-updater modelled after still.fail's Android updater:
 * checks BuildConfig.UPDATE_URL when configured via -PwatchUpdateUrl, downloads APKs with Range resume + SHA-256
 * verification, and hands them to Android's PackageInstaller (with fallback guidance if unknown-sources UI is absent).
 */
object Updates {
    private const val TAG = "sfwatch-update"
    private const val CHECK_INTERVAL_MS = 30 * 60_000L
    private const val MAX_RETRIES = 5
    private const val EXTRA_SESSION = "session"

    val isConfigured: Boolean
        get() = BuildConfig.UPDATE_URL.isNotBlank()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val opMutex = Mutex()

    private val _state = MutableStateFlow<UpdateState>(UpdateState.Idle)
    val state: StateFlow<UpdateState> = _state.asStateFlow()

    @Volatile private var lastCheckedAt = 0L
    @Volatile private var restored = false
    @Volatile private var pendingInstall = false
    @Volatile private var installingRelease: ReleaseInfo? = null
    @Volatile private var installingFile: File? = null
    @Volatile private var activeSessionId: Int = -1

    private fun dir(context: Context): File = File(context.filesDir, "updates").apply { mkdirs() }

    private fun isMetered(context: Context): Boolean {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return false
        return cm.isActiveNetworkMetered
    }

    fun init(context: Context) {
        if (!isConfigured) return
        val app = context.applicationContext
        if (restored) return
        restored = true
        scope.launch {
            restoreReady(app)
            checkInternal(app, manual = false)
        }
    }

    fun onResume(context: Context) {
        if (!isConfigured) return
        val app = context.applicationContext
        val cur = _state.value
        if (cur is UpdateState.NeedPermission && app.packageManager.canRequestPackageInstalls()) {
            _state.value = UpdateState.Ready(cur.release, cur.file)
            if (pendingInstall) {
                pendingInstall = false
                install(app)
                return
            }
        }
        val now = System.currentTimeMillis()
        if (now - lastCheckedAt >= CHECK_INTERVAL_MS && (cur is UpdateState.Idle || cur is UpdateState.UpToDate || cur is UpdateState.Error)) {
            scope.launch { checkInternal(app, manual = false) }
        }
    }

    fun checkNow(context: Context) {
        if (!isConfigured) return
        val app = context.applicationContext
        scope.launch { checkInternal(app, manual = true) }
    }

    fun downloadNow(context: Context) {
        val app = context.applicationContext
        val rel = when (val cur = _state.value) {
            is UpdateState.Available -> cur.release
            is UpdateState.Error -> cur.release
            else -> null
        } ?: return
        scope.launch {
            opMutex.withLock {
                downloadAndVerify(app, rel)
            }
        }
    }

    fun install(context: Context) {
        val app = context.applicationContext
        val (rel, file) = when (val cur = _state.value) {
            is UpdateState.Ready -> cur.release to cur.file
            is UpdateState.NeedPermission -> cur.release to cur.file
            is UpdateState.Installing -> {
                val r = installingRelease ?: cur.release
                val f = installingFile ?: File(dir(app), r.file)
                if (activeSessionId >= 0) {
                    runCatching { app.packageManager.packageInstaller.abandonSession(activeSessionId) }
                    activeSessionId = -1
                }
                r to f
            }
            is UpdateState.Error -> {
                val r = cur.release ?: return
                val f = File(dir(app), r.file)
                if (!f.exists()) {
                    downloadNow(app)
                    return
                }
                r to f
            }
            else -> return
        }
        if (!file.exists()) {
            scope.launch { opMutex.withLock { downloadAndVerify(app, rel) } }
            return
        }
        if (!app.packageManager.canRequestPackageInstalls()) {
            pendingInstall = true
            val opened = runCatching {
                val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                app.startActivity(intent)
                true
            }.getOrDefault(false)
            _state.value = UpdateState.NeedPermission(rel, file, settingsUnavailable = !opened)
            return
        }
        pendingInstall = false
        scope.launch {
            opMutex.withLock {
                commitInstall(app, rel, file)
            }
        }
    }

    private suspend fun restoreReady(app: Context) {
        opMutex.withLock {
            val d = dir(app)
            val metaFile = File(d, "ready.json")
            if (!metaFile.exists()) return@withLock
            val rel = runCatching { ReleaseInfo.fromJson(JSONObject(metaFile.readText())) }.getOrNull()
            val apk = rel?.let { File(d, it.file) }
            if (rel == null || apk == null || !apk.exists() || rel.versionCode <= BuildConfig.VERSION_CODE) {
                cleanOldFiles(d, keep = emptySet())
                return@withLock
            }
            if (runCatching { sha256(apk) == rel.sha256 }.getOrDefault(false)) {
                _state.value = UpdateState.Ready(rel, apk)
            } else {
                apk.delete()
                metaFile.delete()
            }
        }
    }

    private suspend fun checkInternal(app: Context, manual: Boolean) {
        if (!isConfigured) return
        opMutex.withLock {
            val prev = _state.value
            if (prev is UpdateState.Downloading || prev is UpdateState.Installing) return@withLock
            if (manual) _state.value = UpdateState.Checking
            val rel = try {
                fetchLatest(BuildConfig.UPDATE_URL)
            } catch (e: Exception) {
                Log.w(TAG, "check failed: $e")
                if (manual) _state.value = UpdateState.Error(s(R.string.upd_err_check, e.message ?: e.javaClass.simpleName), (prev as? UpdateState.Ready)?.release)
                return@withLock
            }
            lastCheckedAt = System.currentTimeMillis()
            if (rel == null || rel.versionCode <= BuildConfig.VERSION_CODE) {
                cleanOldFiles(dir(app), keep = emptySet())
                _state.value = if (manual) UpdateState.UpToDate else UpdateState.Idle
                return@withLock
            }
            val apk = File(dir(app), rel.file)
            if (apk.exists() && runCatching { sha256(apk) == rel.sha256 }.getOrDefault(false)) {
                File(dir(app), "ready.json").writeText(rel.toJson().toString())
                _state.value = UpdateState.Ready(rel, apk)
                return@withLock
            }
            if (!manual && isMetered(app)) {
                _state.value = UpdateState.Available(rel)
                return@withLock
            }
            downloadAndVerify(app, rel)
        }
    }

    private fun fetchLatest(feedUrl: String): ReleaseInfo? {
        val conn = (URL(feedUrl).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 20_000
            useCaches = false
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "stillfail-watch/${BuildConfig.VERSION_NAME}")
            setRequestProperty("Accept", "application/json")
        }
        try {
            val code = conn.responseCode
            if (code == 404) return null
            if (code !in 200..299) throw IOException("HTTP $code")
            val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            return ReleaseInfo.fromJson(JSONObject(text))
        } finally {
            conn.disconnect()
        }
    }

    private suspend fun downloadAndVerify(app: Context, rel: ReleaseInfo) {
        val d = dir(app)
        val apk = File(d, rel.file)
        val part = File(d, "${rel.file}.part")
        cleanOldFiles(d, keep = setOf(apk.name, part.name))
        if (apk.exists() && runCatching { sha256(apk) == rel.sha256 }.getOrDefault(false)) {
            File(d, "ready.json").writeText(rel.toJson().toString())
            _state.value = UpdateState.Ready(rel, apk)
            return
        }
        apk.delete()
        if (rel.size > 0 && part.length() > rel.size) part.delete()

        val startPct = if (rel.size > 0) ((part.length() * 100L) / rel.size).toInt().coerceIn(0, 99) else 0
        _state.value = UpdateState.Downloading(rel, startPct)

        var failures = 0
        while (true) {
            val before = part.length()
            try {
                downloadChunk(rel, part)
                break
            } catch (e: Exception) {
                Log.w(TAG, "download attempt failed: $e")
                if (part.length() > before) failures = 0
                if (++failures >= MAX_RETRIES) {
                    _state.value = UpdateState.Error(s(R.string.upd_err_download, e.message ?: e.javaClass.simpleName), rel)
                    return
                }
                delay(1000L shl (failures - 1))
            }
        }

        val got = try {
            sha256(part)
        } catch (e: Exception) {
            part.delete()
            _state.value = UpdateState.Error(s(R.string.upd_err_verify, e.message ?: s(R.string.upd_err_io)), rel)
            return
        }
        if (got != rel.sha256) {
            part.delete()
            _state.value = UpdateState.Error(s(R.string.upd_err_checksum), rel)
            return
        }
        if (!part.renameTo(apk)) {
            part.delete()
            _state.value = UpdateState.Error(s(R.string.upd_err_save), rel)
            return
        }
        File(d, "ready.json").writeText(rel.toJson().toString())
        Log.i(TAG, "downloaded ${rel.file} (${apk.length()} bytes), sha256 verified")
        _state.value = UpdateState.Ready(rel, apk)
    }

    private fun downloadChunk(rel: ReleaseInfo, part: File) {
        val have = part.length()
        if (rel.size > 0 && have >= rel.size) return
        val conn = (URL(rel.url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            setRequestProperty("User-Agent", "stillfail-watch/${BuildConfig.VERSION_NAME}")
            if (have > 0) setRequestProperty("Range", "bytes=$have-")
        }
        try {
            val status = conn.responseCode
            if (status == 416) return
            if (status != 200 && status != 206) throw IOException("HTTP $status")
            val append = status == 206
            var done = if (append) have else 0L
            val total = if (rel.size > 0) rel.size else conn.contentLengthLong.let { if (it > 0) done + it else -1L }
            var lastPct = -1
            conn.inputStream.use { input ->
                FileOutputStream(part, append).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        done += n
                        val pct = if (total > 0) ((done * 100L) / total).toInt().coerceIn(0, 99) else -1
                        if (pct != lastPct) {
                            lastPct = pct
                            _state.value = UpdateState.Downloading(rel, pct.coerceAtLeast(0))
                        }
                    }
                }
            }
            if (rel.size > 0 && done < rel.size) throw IOException(s(R.string.upd_err_interrupted, done, rel.size))
        } finally {
            conn.disconnect()
        }
    }

    private fun commitInstall(app: Context, rel: ReleaseInfo, apk: File) {
        _state.value = UpdateState.Installing(rel)
        installingRelease = rel
        installingFile = apk
        var sessionId = -1
        try {
            File(dir(app), "pending_notice").writeText(rel.versionName)
            val installer = app.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(app.packageName)
                setSize(apk.length())
                if (Build.VERSION.SDK_INT >= 31) {
                    setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
            }
            sessionId = installer.createSession(params)
            activeSessionId = sessionId
            installer.openSession(sessionId).use { session ->
                session.openWrite("update.apk", 0, apk.length()).use { out ->
                    FileInputStream(apk).use { input ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                        }
                    }
                    session.fsync(out)
                }
                val intent = Intent(app, InstallResult::class.java).putExtra(EXTRA_SESSION, sessionId)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val sender = PendingIntent.getBroadcast(app, sessionId, intent, flags).intentSender
                session.commit(sender)
            }
        } catch (e: Exception) {
            Log.e(TAG, "commitInstall failed", e)
            if (sessionId >= 0) runCatching { app.packageManager.packageInstaller.abandonSession(sessionId) }
            activeSessionId = -1
            _state.value = UpdateState.Error(s(R.string.upd_err_launch, e.message ?: e.javaClass.simpleName), rel)
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun cleanOldFiles(d: File, keep: Set<String>) {
        d.listFiles()?.forEach { f ->
            if (f.name !in keep && f.name != "pending_notice") f.delete()
        }
    }

    class InstallResult : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
            val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
            val sid = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, intent.getIntExtra(EXTRA_SESSION, -1))
            if (activeSessionId >= 0 && sid >= 0 && sid != activeSessionId) return
            val rel = installingRelease
            val file = installingFile
            Log.i(TAG, "install result status=$status msg=$msg")
            when (status) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    @Suppress("DEPRECATION")
                    val confirm: Intent? = if (Build.VERSION.SDK_INT >= 33) {
                        intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    } else {
                        intent.getParcelableExtra(Intent.EXTRA_INTENT)
                    }
                    if (confirm == null) {
                        _state.value = UpdateState.Error(s(R.string.upd_err_no_confirm), rel)
                        return
                    }
                    runCatching {
                        context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }.onFailure { e ->
                        Log.e(TAG, "launch confirm failed", e)
                        _state.value = UpdateState.Error(s(R.string.upd_err_open_confirm, e.message ?: e.javaClass.simpleName), rel)
                    }
                }
                PackageInstaller.STATUS_SUCCESS -> {
                    activeSessionId = -1
                    _state.value = UpdateState.Idle
                }
                PackageInstaller.STATUS_FAILURE_ABORTED -> {
                    activeSessionId = -1
                    if (rel != null && file != null && file.exists()) {
                        _state.value = UpdateState.Ready(rel, file)
                    } else {
                        _state.value = UpdateState.Idle
                    }
                }
                else -> {
                    activeSessionId = -1
                    val detail = msg.ifEmpty { "code=$status" }
                    _state.value = UpdateState.Error(s(R.string.upd_err_install, detail), rel)
                }
            }
        }
    }

    class Replaced : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val app = context.applicationContext
            val d = dir(app)
            val noticeFile = File(d, "pending_notice")
            val version = runCatching { if (noticeFile.exists()) noticeFile.readText().trim() else "" }.getOrDefault("")
            d.listFiles()?.forEach { it.delete() }
            if (version.isNotEmpty()) {
                Notify.showUpdateDone(app, version)
            }
        }
    }
}
