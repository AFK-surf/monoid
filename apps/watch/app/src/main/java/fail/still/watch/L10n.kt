package fail.still.watch

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import androidx.annotation.StringRes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONObject
import java.util.Locale

internal enum class LangMode(val code: String) {
    AUTO(""),
    EN("en"),
    ZH("zh");

    companion object {
        fun of(code: String?): LangMode = entries.firstOrNull { it.code == code } ?: AUTO
    }
}

/**
 * Watch-wide reactive localization backed by Android string resources (`values/strings.xml` for English default
 * and `values-zh/strings.xml` for Chinese) and kept in sync with `client/core-ts` (`prefs.language` + `client.device.locale`).
 */
internal object L10n {
    private const val PREFS_NAME = "sfwatch_prefs"
    private const val KEY_LANG = "lang_mode"

    @Volatile private var appContext: Context? = null
    @Volatile private var lastSystemTag: String = ""

    var mode by mutableStateOf(LangMode.AUTO)
        private set

    var langTag by mutableStateOf("en")
        private set

    var isZh by mutableStateOf(false)
        private set

    private var activeResources by mutableStateOf<Resources?>(null)

    fun init(context: Context) {
        val app = context.applicationContext
        appContext = app
        val saved = app.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_LANG, "")
        mode = LangMode.of(saved)
        applyResources(app, mode)
    }

    /** Re-reads system locale when returning to foreground in AUTO mode; returns true if locale changed. */
    fun refreshSystemLocale(context: Context): Boolean {
        val app = context.applicationContext
        if (appContext == null) appContext = app
        val sysTag = systemLocale().toLanguageTag()
        val changed = sysTag != lastSystemTag
        if (changed || activeResources == null) {
            applyResources(app, mode)
            if (changed) Notify.updateChannelName(app)
        }
        return changed
    }

    fun setMode(context: Context, next: LangMode) {
        val app = context.applicationContext
        appContext = app
        mode = next
        app.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putString(KEY_LANG, next.code).apply()
        applyResources(app, next)
        Notify.updateChannelName(app)
        syncToCore()
    }

    /** Push any explicit language override to `core-ts` prefs after core boots (AUTO follows `client.device.locale`). */
    fun syncToCore() {
        val langVal: Any = when (mode) {
            LangMode.AUTO -> JSONObject.NULL
            LangMode.EN -> "en"
            LangMode.ZH -> "zh"
        }
        Core.fire("prefs.set", JSONObject().put("language", langVal))
    }

    fun quickReplies(): List<String> = if (isZh) listOf("行", "还是不行") else listOf("OK", "still fail")

    fun speechLocaleTag(): String = when (mode) {
        LangMode.EN -> "en-US"
        LangMode.ZH -> "zh-CN"
        LangMode.AUTO -> systemLocale().toLanguageTag().ifEmpty { "en-US" }
    }

    fun systemLanguageName(): String {
        val sys = systemLocale()
        return if (sys.language.equals("zh", ignoreCase = true)) {
            s(R.string.lang_zh)
        } else {
            sys.getDisplayLanguage(Locale.ENGLISH).ifEmpty { "English" }
        }
    }

    fun modeLabel(m: LangMode): String = when (m) {
        LangMode.AUTO -> s(R.string.lang_auto)
        LangMode.EN -> s(R.string.lang_en)
        LangMode.ZH -> s(R.string.lang_zh)
    }

    fun currentSummary(): String = when (mode) {
        LangMode.AUTO -> s(R.string.lang_auto_sub, systemLanguageName())
        LangMode.EN -> s(R.string.lang_en)
        LangMode.ZH -> s(R.string.lang_zh)
    }

    fun get(@StringRes id: Int): String {
        val res = activeResources ?: appContext?.resources
        return res?.getString(id) ?: ""
    }

    fun get(@StringRes id: Int, vararg args: Any): String {
        val res = activeResources ?: appContext?.resources
        return res?.getString(id, *args) ?: ""
    }

    private fun systemLocale(): Locale {
        val ctx = appContext
        return if (ctx != null) {
            ctx.resources.configuration.locales.get(0) ?: Locale.getDefault()
        } else {
            Locale.getDefault()
        }
    }

    private fun applyResources(app: Context, m: LangMode) {
        val sys = app.resources.configuration.locales.get(0) ?: Locale.getDefault()
        lastSystemTag = sys.toLanguageTag()
        val effectiveLocale = when (m) {
            LangMode.AUTO -> if (sys.language.equals("zh", ignoreCase = true)) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
            LangMode.EN -> Locale.ENGLISH
            LangMode.ZH -> Locale.SIMPLIFIED_CHINESE
        }
        val zh = effectiveLocale.language.equals("zh", ignoreCase = true)
        val cfg = Configuration(app.resources.configuration).apply {
            setLocale(effectiveLocale)
        }
        activeResources = app.createConfigurationContext(cfg).resources
        isZh = zh
        langTag = "${m.code}:${effectiveLocale.toLanguageTag()}"
    }
}

internal fun s(@StringRes id: Int): String = L10n.get(id)
internal fun s(@StringRes id: Int, vararg args: Any): String = L10n.get(id, *args)
