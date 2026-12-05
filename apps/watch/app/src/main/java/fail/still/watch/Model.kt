package fail.still.watch

import org.json.JSONArray
import org.json.JSONObject

/// What the watch shows of the core's topics (client/core-ts/src/shapes/schema.ts): a sidebar row (`ChatItem`), a chat's
/// messages (`ChatView`), its card (`RowDecision`).

data class Option(
    val label: String,
    val detail: String,
    val recommended: Boolean,
    val closes: Boolean = false,
)

sealed interface TextBlock {
    data class Prose(val text: String) : TextBlock
    data class Code(val lang: String, val code: String, val lineCount: Int) : TextBlock
}

data class RigAskInfo(
    val request: String,
    val rig: String,
    val name: String,
    val deviceName: String,
    val reason: String,
    val timeoutKind: String,
    val timeoutSeconds: Long,
    val status: String,
    val why: String,
    val rawJson: String,
)

data class PhoneAskInfo(
    val request: String,
    val reason: String,
    val lasts: String,
    val status: String,
)

data class VaultAskInfo(
    val request: String,
    val name: String,
    val reason: String,
    val command: String,
    val mode: String,
    val howText: String,
    val status: String,
    val answer: String,
)

data class PasswordAskInfo(
    val request: String,
    val query: String,
    val uri: String,
    val reason: String,
    val command: String,
    val howText: String,
    val status: String,
    val answer: String,
)

data class SignInAskInfo(
    val id: String,
    val site: String,
    val reason: String,
    val status: String,
)

data class PendingCard(
    val seq: Long,
    val type: String, // options | text | login | ""
    val assigneeText: String,
    val placeholder: String,
    val options: List<Option>,
    val loginId: String,
    val rigAsk: RigAskInfo? = null,
    val phoneAsk: PhoneAskInfo? = null,
    val vaultAsk: VaultAskInfo? = null,
    val passwordAsk: PasswordAskInfo? = null,
    val signInAsk: SignInAskInfo? = null,
) {
    val isSpecialAsk: Boolean
        get() = rigAsk != null || phoneAsk != null || vaultAsk != null || passwordAsk != null || signInAsk != null || loginId.isNotEmpty()
}

data class OutboxItem(
    val id: String,
    val text: String,
    val blocks: List<TextBlock>,
    val attachments: List<Attachment>,
    val state: String, // sending | sent | failed
    val error: String,
    val waits: String,
    val held: Boolean,
    val unsure: Boolean,
    val finalFail: Boolean,
)

data class Chat(
    /** Its station's address, `<workspace>/<station>`. */
    val station: String,
    val thread: Long,
    val title: String,
    /** Its second line as the sidebar says it: what waits, what an agent needs, the last message. */
    val line: String,
    /** alert | wait | busy | done | … (ChatItem `tone`). */
    val tone: String,
    val unread: Boolean,
    val pinned: Boolean,
    val stationName: String = "",
    /** Project name ("": cross-project/unclassified, non-empty: project name). */
    val project: String = "",
    /** Non-empty when opening a freshly created chat before its real thread id arrives, or from row.session. */
    val session: String = "",
    val archived: Boolean = false,
    val swipeArchive: Boolean = false,
    val swipeAsk: String = "",
    val dayLabel: String = "",
    val settled: Boolean = false,
) {
    val key: String get() = if (thread > 0L) "$station/$thread" else "$station/$session"
    val waiting: Boolean get() = tone == "wait"
    val working: Boolean get() = tone == "busy"
}

data class ArchiveData(
    val items: List<Chat>,
    val total: Int,
    val more: Boolean,
    val note: String,
)

data class Attachment(
    val name: String,
    val storedName: String,
    val size: Long,
    val width: Int,
    val height: Int,
    val owner: String,
    val isImage: Boolean,
)

data class Entry(
    val seq: Long,
    val author: String,
    val agent: Boolean,
    val text: String,
    val blocks: List<TextBlock> = emptyList(),
    val attachments: List<Attachment> = emptyList(),
    val sending: Boolean = false,
)

data class AgentInfo(val key: String, val model: String, val runtime: String, val effort: String)

data class Opened(
    val threadId: Long,
    val title: String,
    val messages: List<Entry>,
    val outbox: List<OutboxItem>,
    val decisionSeq: Long,
    val options: List<Option>,
    val decisionCard: PendingCard?,
    val pendingAsks: List<PendingCard>,
    val stateAsk: Long,
    /** The agent at work and since when (ms), else null. */
    val working: Pair<String, Long>?,
    val agent: AgentInfo?,
    val stateText: String,
    val pending: Boolean,
    val archived: Boolean,
    val pinned: Boolean?,
    val archivable: Boolean,
    val watchText: String,
    val watchAsk: String,
    val more: Boolean,
    val newer: Boolean,
    val older: String,
    val olderFailed: String,
)

data class StationChoice(
    val id: String,
    val station: String,
    val name: String,
    val online: Boolean,
)

data class NewChatInfo(
    val station: StationChoice?,
    val stations: List<StationChoice>,
    val autoStation: Boolean,
    val autoPoolCount: Int,
    val next: String,
    val modelName: String,
    val runtime: String,
    val effort: String,
    val showRuntime: Boolean,
    val waiting: Boolean,
    val problem: String,
    val presetModel: Boolean,
    val presetStations: Boolean,
)

data class PickOption(
    val model: String,
    val name: String,
    val shortName: String,
    val usualText: String,
    val liked: Boolean,
)

data class PickCombo(
    val model: String,
    val runtime: String,
    val effort: String,
    val name: String,
    val text: String,
    val selected: Boolean,
)

data class PickInfo(
    val options: List<PickOption>,
    val combos: List<PickCombo>,
    val runtimes: List<String>,
    val runtimeFixed: Boolean,
    val efforts: List<String>,
    val draftModel: String,
    val draftRuntime: String,
    val draftEffort: String,
    val modelText: String,
    val changed: Boolean,
    val saveText: String,
    val safeModeBlock: String,
)

private fun JSONObject.str(k: String): String = optString(k).takeIf { has(k) && it != "null" }.orEmpty()

private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).mapNotNull { optString(it).takeIf { s -> s.isNotEmpty() && s != "null" } }

/** The `chats` topic's rows (ChatsView: its days, pinned ones first), as they come. */
fun chatsOf(value: Any?): List<Chat> {
    val v = value as? JSONObject ?: return emptyList()
    return v.optJSONArray("days").objects().flatMap { day ->
        val dayLabel = if (day.optBoolean("pinned", false) || day.optInt("daysAgo", 0) < 0) "" else day.str("label")
        day.optJSONArray("items").objects().mapNotNull { r ->
            if (r.optBoolean("hidden")) return@mapNotNull null
            val thread = r.optLong("thread", 0)
            if (thread == 0L) return@mapNotNull null
            val last = r.optJSONObject("last")
            val line = r.str("stateText").ifEmpty { last?.str("preview").orEmpty() }.ifEmpty { last?.str("text").orEmpty() }
            Chat(
                station = r.str("station"),
                thread = thread,
                title = r.str("title").ifEmpty { s(R.string.chat_fallback_title, thread) },
                line = plain(line),
                tone = r.str("tone"),
                unread = r.optBoolean("unread"),
                pinned = r.optBoolean("pinned"),
                stationName = r.str("stationName"),
                project = r.str("project"),
                session = r.str("session"),
                archived = r.optBoolean("archived"),
                swipeArchive = r.optBoolean("swipeArchive", true),
                swipeAsk = r.str("swipeAsk"),
                dayLabel = dayLabel,
                settled = r.optBoolean("settled"),
            )
        }
    }
}

/** The `archive` topic's rows (ArchiveView: grouped by archived day, newest first). */
fun archiveOf(value: Any?): ArchiveData? {
    val v = value as? JSONObject ?: return null
    val items = v.optJSONArray("days").objects().flatMap { day ->
        val dayLabel = day.str("label")
        day.optJSONArray("items").objects().mapNotNull { r ->
            val station = r.str("station")
            val thread = r.optLong("thread", 0L)
            val session = r.str("session")
            if (station.isEmpty() || (thread == 0L && session.isEmpty())) return@mapNotNull null
            val clock = r.str("clock")
            val how = r.str("how")
            val last = plain(r.str("last"))
            val prefix = listOf(dayLabel, clock, how).filter { it.isNotEmpty() }.joinToString(" · ")
            val line = listOf(prefix, last).filter { it.isNotEmpty() }.joinToString("\n")
            Chat(
                station = station,
                thread = thread,
                title = r.str("title").ifEmpty { if (thread > 0L) s(R.string.chat_fallback_title, thread) else session },
                line = line,
                tone = "",
                unread = false,
                pinned = false,
                stationName = r.str("place"),
                session = session,
                archived = true,
                swipeArchive = true,
            )
        }
    }
    return ArchiveData(
        items = items,
        total = v.optInt("total", items.size),
        more = v.optBoolean("more"),
        note = v.str("note"),
    )
}

private val IMAGE_EXT = setOf("png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "heic", "heif", "avif", "svg")

private fun JSONArray?.attachments(): List<Attachment> = objects().mapNotNull { a ->
    val path = a.str("path")
    val fromPath = path.substringAfterLast('/').substringAfterLast('\\')
    val name = a.str("name").ifEmpty { fromPath }
    val storedName = fromPath.ifEmpty { name }
    if (name.isEmpty() && storedName.isEmpty()) return@mapNotNull null
    val ext = (name.ifEmpty { storedName }).substringAfterLast('.', "").lowercase()
    Attachment(
        name = name.ifEmpty { storedName },
        storedName = storedName,
        size = a.optLong("size", 0L),
        width = a.optInt("width", 0),
        height = a.optInt("height", 0),
        owner = a.str("owner"),
        isImage = ext in IMAGE_EXT,
    )
}

fun formatBytes(bytes: Long): String = when {
    bytes <= 0L -> ""
    bytes < 1024L -> "${bytes}B"
    bytes < 1024L * 1024L -> "${(bytes + 512L) / 1024L}KB"
    else -> "%.1fMB".format(bytes / (1024.0 * 1024.0))
}

private fun parseOptions(arr: JSONArray?): List<Option> = arr.objects().mapNotNull { o ->
    val label = o.str("label")
    if (label.isEmpty()) return@mapNotNull null
    Option(
        label = label,
        detail = o.str("detail"),
        recommended = o.optBoolean("recommended"),
        closes = o.optBoolean("closes"),
    )
}

private fun parseCard(seq: Long, card: JSONObject?, fallbackOptions: List<Option> = emptyList()): PendingCard? {
    if (card == null && fallbackOptions.isEmpty()) return null
    val type = card?.str("type").orEmpty()
    val opts = card?.optJSONArray("options")?.let { parseOptions(it) }?.ifEmpty { fallbackOptions } ?: fallbackOptions
    val rigObj = card?.optJSONObject("rigAsk")
    val rigAsk = rigObj?.let { r ->
        RigAskInfo(
            request = r.str("request"),
            rig = r.str("rig"),
            name = r.str("name").ifEmpty { r.str("rig") },
            deviceName = r.str("deviceName"),
            reason = r.str("reason"),
            timeoutKind = r.str("timeoutKind").ifEmpty { "idle" },
            timeoutSeconds = r.optLong("timeoutSeconds", 3600L),
            status = r.str("status"),
            why = r.str("why"),
            rawJson = r.toString(),
        )
    }
    val phoneObj = card?.optJSONObject("phoneAsk")
    val phoneAsk = phoneObj?.let { p ->
        PhoneAskInfo(
            request = p.str("request"),
            reason = p.str("reason"),
            lasts = p.str("lasts"),
            status = p.str("status"),
        )
    }
    val vaultObj = card?.optJSONObject("vaultAsk")
    val vaultAsk = vaultObj?.let { v ->
        VaultAskInfo(
            request = card.str("vault").ifEmpty { v.str("request") },
            name = v.str("name"),
            reason = v.str("reason"),
            command = v.str("command"),
            mode = v.str("mode"),
            howText = v.str("howText"),
            status = v.str("status"),
            answer = v.str("answer"),
        )
    }
    val pwObj = card?.optJSONObject("passwordAsk")
    val passwordAsk = pwObj?.let { p ->
        PasswordAskInfo(
            request = p.str("request"),
            query = p.str("query"),
            uri = p.str("uri"),
            reason = p.str("reason"),
            command = p.str("command"),
            howText = p.str("howText"),
            status = p.str("status"),
            answer = p.str("answer"),
        )
    }
    val signObj = card?.optJSONObject("signinAsk")
    val signInAsk = signObj?.let { s ->
        SignInAskInfo(
            id = s.str("id"),
            site = s.str("site"),
            reason = s.str("reason"),
            status = s.str("status"),
        )
    }
    val loginId = card?.str("login").orEmpty()
    if (opts.isEmpty() && type != "text" && rigAsk == null && phoneAsk == null && vaultAsk == null && passwordAsk == null && signInAsk == null && loginId.isEmpty()) {
        return null
    }
    return PendingCard(
        seq = seq,
        type = type,
        assigneeText = card?.str("assigneeText").orEmpty(),
        placeholder = card?.str("placeholder").orEmpty(),
        options = opts,
        loginId = loginId,
        rigAsk = rigAsk,
        phoneAsk = phoneAsk,
        vaultAsk = vaultAsk,
        passwordAsk = passwordAsk,
        signInAsk = signInAsk,
    )
}

private fun PendingCard.hasOpenApproval(): Boolean =
    (rigAsk != null && rigAsk.status.isEmpty()) ||
        (phoneAsk != null && phoneAsk.status.isEmpty()) ||
        (vaultAsk != null && vaultAsk.status.isEmpty() && vaultAsk.answer != "decided") ||
        (passwordAsk != null && passwordAsk.status.isEmpty() && passwordAsk.answer != "decided") ||
        (signInAsk != null && signInAsk.status.isEmpty())

/** The `chat` topic's value (ChatView). */
fun openedOf(value: Any?): Opened? {
    val v = value as? JSONObject ?: return null
    val decision = v.optJSONObject("decision")?.takeIf { !it.optBoolean("dismissed") }
    val decisionSeq = decision?.optLong("seq") ?: 0L
    val decisionOptions = parseOptions(decision?.optJSONArray("options"))
    val decisionCard = decision?.let { d ->
        parseCard(decisionSeq, d.optJSONObject("card"), decisionOptions)
    }
    val rawMessages = v.optJSONArray("messages").objects()
    val lastPersonSeq = rawMessages
        .filter { it.str("authorKind") == "person" }
        .maxOfOrNull { it.optLong("seq") } ?: 0L
    val pendingAsks = mutableListOf<PendingCard>()
    val seenAskSeqs = mutableSetOf<Long>()
    val messages = rawMessages.mapNotNull { m ->
        val seq = m.optLong("seq")
        val agent = m.str("authorKind") == "agent"
        val by = m.optJSONObject("by")
        val name = by?.str("name").orEmpty().ifEmpty { by?.str("agent").orEmpty() }
            .ifEmpty { if (agent) "agent" else m.str("author") }
        val text = if (m.optBoolean("system")) {
            m.optJSONObject("notice")?.str("words").orEmpty().ifEmpty { m.str("text") }
        } else {
            m.str("text")
        }
        val msgCard = m.optJSONObject("card")?.let { parseCard(seq, it) }
        val msgResolved = m.optJSONObject("decision")?.optBoolean("resolved") == true
        val concurrentBatch = decisionCard != null && decisionCard.isSpecialAsk && seq > lastPersonSeq
        if (msgCard != null && msgCard.hasOpenApproval() && (!msgResolved || concurrentBatch) && seenAskSeqs.add(seq)) {
            pendingAsks.add(msgCard)
        }
        val blocks = parseBlocks(text)
        val cleaned = plain(text)
        val atts = m.optJSONArray("attachments").attachments()
        if (blocks.isEmpty() && atts.isEmpty()) null else Entry(seq, name, agent, cleaned, blocks, atts)
    }
    val outbox = v.optJSONArray("outbox").objects().mapNotNull { o ->
        val raw = o.str("text")
        val blocks = parseBlocks(raw)
        val cleaned = plain(raw)
        val atts = o.optJSONArray("attachments").attachments()
        if (blocks.isEmpty() && atts.isEmpty()) return@mapNotNull null
        OutboxItem(
            id = o.str("id"),
            text = cleaned,
            blocks = blocks,
            attachments = atts,
            state = o.str("state").ifEmpty { "sending" },
            error = o.str("error"),
            waits = o.str("waits"),
            held = o.optBoolean("held"),
            unsure = o.optBoolean("unsure"),
            finalFail = o.optBoolean("final"),
        )
    }
    // Avoid showing the same seq twice if decision already carries the approval card
    val extraAsks = pendingAsks.filter { it.seq != decisionSeq }
    var working: Pair<String, Long>? = null
    var firstAgent: AgentInfo? = null
    for (a in v.optJSONArray("agents").objects()) {
        val sess = a.optJSONObject("session")
        val key = sess?.str("key").orEmpty()
        if (firstAgent == null && key.isNotEmpty()) {
            firstAgent = AgentInfo(
                key = key,
                model = sess?.str("model").orEmpty(),
                runtime = sess?.str("runtime").orEmpty(),
                effort = sess?.str("effort").orEmpty(),
            )
        }
        val since = a.optLong("since", 0)
        if (since > 0) working = key to since
    }
    val watch = v.optJSONObject("watch")
    val pinnedVal: Boolean? = if (v.has("pinned") && !v.isNull("pinned")) v.optBoolean("pinned") else null
    return Opened(
        threadId = v.optJSONObject("thread")?.optLong("id", 0L) ?: 0L,
        title = v.str("title"),
        messages = messages,
        outbox = outbox,
        decisionSeq = decisionSeq,
        options = decisionCard?.options ?: decisionOptions,
        decisionCard = decisionCard,
        pendingAsks = extraAsks,
        stateAsk = v.optLong("stateAsk", 0L),
        working = working,
        agent = firstAgent,
        stateText = plain(v.str("stateText")),
        pending = v.optBoolean("pending"),
        archived = v.optBoolean("archived"),
        pinned = pinnedVal,
        archivable = v.optBoolean("archivable"),
        watchText = watch?.str("text").orEmpty(),
        watchAsk = watch?.str("ask").orEmpty(),
        more = v.optBoolean("more"),
        newer = v.optBoolean("newer"),
        older = v.str("older"),
        olderFailed = v.str("olderFailed"),
    )
}

/** The `newChat` topic's value (NewChatView). */
fun newChatOf(value: Any?): NewChatInfo? {
    val v = value as? JSONObject ?: return null
    fun stationOf(o: JSONObject?): StationChoice? {
        if (o == null) return null
        val id = o.str("id")
        val addr = o.str("station")
        if (id.isEmpty() && addr.isEmpty()) return null
        return StationChoice(id = id, station = addr, name = o.str("name").ifEmpty { id }, online = o.optBoolean("online", true))
    }
    val pick = v.optJSONObject("pick")
    val pickVal = pick?.optJSONObject("value")
    val pickOpt = pick?.optJSONObject("valueOption")
    val modelName = pickOpt?.str("name").orEmpty()
        .ifEmpty { pickOpt?.str("shortName").orEmpty() }
        .ifEmpty { pickVal?.str("model").orEmpty() }
    val runtime = pickVal?.str("runtime").orEmpty().ifEmpty { v.str("runtime") }
    val effort = pickVal?.str("effort").orEmpty().ifEmpty { v.str("effort") }
    return NewChatInfo(
        station = stationOf(v.optJSONObject("station")),
        stations = v.optJSONArray("stations").objects().mapNotNull { stationOf(it) },
        autoStation = v.optBoolean("autoStation"),
        autoPoolCount = v.optInt("autoPoolCount", 0),
        next = v.str("next"),
        modelName = modelName,
        runtime = runtime,
        effort = effort,
        showRuntime = pick?.optBoolean("showRuntime") == true,
        waiting = v.optBoolean("waiting"),
        problem = v.str("problem"),
        presetModel = v.optBoolean("presetModel"),
        presetStations = v.optBoolean("presetStations"),
    )
}

/** The `pick` topic's value (PickView). */
fun pickOf(value: Any?): PickInfo? {
    val v = value as? JSONObject ?: return null
    val options = v.optJSONArray("options").objects().mapNotNull { o ->
        if (o.str("availability") == "borrowable") return@mapNotNull null
        val model = o.str("model")
        if (model.isEmpty()) return@mapNotNull null
        PickOption(
            model = model,
            name = o.str("name").ifEmpty { model },
            shortName = o.str("shortName").ifEmpty { o.str("name").ifEmpty { model } },
            usualText = o.str("usualText"),
            liked = o.optBoolean("liked"),
        )
    }
    val combos = v.optJSONArray("combos").objects().mapNotNull { c ->
        val model = c.str("model")
        if (model.isEmpty()) return@mapNotNull null
        PickCombo(
            model = model,
            runtime = c.str("runtime"),
            effort = c.str("effort"),
            name = c.str("name").ifEmpty { model },
            text = c.str("text"),
            selected = c.optBoolean("selected"),
        )
    }
    val draft = v.optJSONObject("draft")
    return PickInfo(
        options = options,
        combos = combos,
        runtimes = v.optJSONArray("runtimes").strings(),
        runtimeFixed = v.optBoolean("runtimeFixed"),
        efforts = v.optJSONArray("efforts").strings(),
        draftModel = draft?.str("model").orEmpty(),
        draftRuntime = draft?.str("runtime").orEmpty(),
        draftEffort = draft?.str("effort").orEmpty(),
        modelText = v.str("modelShort").ifEmpty { v.str("modelText") },
        changed = v.optBoolean("changed"),
        saveText = v.str("saveText"),
        safeModeBlock = v.str("safeModeBlock"),
    )
}

fun runtimeLabel(rt: String): String = when (rt) {
    "claude" -> "Claude"
    "codex" -> "Codex"
    "copilot" -> "Copilot"
    "cursor" -> "Cursor"
    "devin" -> "Devin"
    "grok" -> "Grok"
    "dsh" -> "DeepSeek"
    "hermes" -> "Hermes"
    "agy" -> "Agy"
    "pi" -> "Pi"
    "kiro" -> "Kiro"
    else -> rt
}

/** The agent's current step, its card's line marked `now` (AgentCardView `latest`). */
fun doingOf(value: Any?): String? {
    val v = value as? JSONObject ?: return null
    return v.optJSONArray("latest").objects().lastOrNull { it.optBoolean("now") }?.str("text")?.ifEmpty { null }
}

// --- v0.6.1: Projects (#7), Lazy History/AgentBrief (#6), Stations & LongJobs (#8) ---

data class ProjectItem(
    val name: String,
    val chatCount: Int,
    val runningCount: Int,
    val alertCount: Int,
    val askingCount: Int,
    val unreadCount: Int,
)

data class ProjectsData(
    val items: List<ProjectItem>,
    val total: Int,
    val unclassifiedCount: Int,
)

fun projectsOf(value: Any?): ProjectsData? {
    val v = value as? JSONObject ?: return null
    val items = v.optJSONArray("items").objects().mapNotNull { o ->
        val name = o.str("name")
        if (name.isEmpty()) return@mapNotNull null
        ProjectItem(
            name = name,
            chatCount = o.optInt("chatCount", 0),
            runningCount = o.optInt("runningCount", 0),
            alertCount = o.optInt("alertCount", 0),
            askingCount = o.optInt("askingCount", 0),
            unreadCount = o.optInt("unreadCount", 0),
        )
    }
    return ProjectsData(
        items = items,
        total = v.optInt("total", 0),
        unclassifiedCount = v.optInt("unclassifiedCount", 0),
    )
}

data class PlanStep(val text: String, val status: String)
data class AgentTaskItem(val id: String, val kindText: String, val text: String)
data class AgentLatestLine(val key: String, val text: String, val now: Boolean)

data class AgentBrief(
    val workLine: String,
    val cost: String,
    val tokens: String,
    val contextText: String,
    val contextLevel: String,
    val planText: String,
    val plan: List<PlanStep>,
    val tasks: List<AgentTaskItem>,
    val latest: List<AgentLatestLine>,
)

fun agentBriefOf(value: Any?): AgentBrief? {
    val v = value as? JSONObject ?: return null
    val ctx = v.optJSONObject("context")
    return AgentBrief(
        workLine = v.str("workLine"),
        cost = v.str("cost"),
        tokens = v.str("tokens"),
        contextText = ctx?.str("text").orEmpty(),
        contextLevel = ctx?.str("level").orEmpty(),
        planText = v.str("planText"),
        plan = v.optJSONArray("plan").objects().mapNotNull { p ->
            val t = p.str("text")
            if (t.isEmpty()) null else PlanStep(t, p.str("status"))
        },
        tasks = v.optJSONArray("tasks").objects().mapNotNull { tk ->
            val t = tk.str("text")
            if (t.isEmpty()) null else AgentTaskItem(tk.str("id"), tk.str("kindText"), t)
        },
        latest = v.optJSONArray("latest").objects().mapNotNull { l ->
            val t = l.str("text")
            if (t.isEmpty()) null else AgentLatestLine(l.str("key"), t, l.optBoolean("now"))
        },
    )
}

data class HistoryStepRow(
    val rowKey: String,
    val isThought: Boolean,
    val title: String,
    val subtitle: String,
    val call: String,
    val result: String,
    val failed: Boolean,
    val brief: Boolean,
    val entries: List<Long>,
)

data class HistoryEntryItem(
    val key: String,
    val kind: String, // group | post | mark | text | received
    val turnTime: String,
    val title: String,
    val detail: String,
    val failed: Boolean,
    val failures: Int,
    val pending: Int,
    val rows: List<HistoryStepRow>,
)

data class HistoryData(
    val items: List<HistoryEntryItem>,
    val live: List<String>,
    val phaseText: String,
    val usageLine: String,
    val edge: String,
    val loaded: Boolean,
    val more: Boolean,
    val older: String,
    val failed: String,
)

private fun JSONArray?.longs(): List<Long> = if (this == null) emptyList() else (0 until length()).map { optLong(it) }

fun historyOf(value: Any?): HistoryData? {
    val v = value as? JSONObject ?: return null
    val live = v.optJSONArray("live").objects().mapNotNull { it.str("text").takeIf { s -> s.isNotEmpty() } }
    val phaseText = v.optJSONObject("phase")?.str("text").orEmpty()
    val usageLine = v.str("usageLine")
    val items = v.optJSONArray("items").objects().mapNotNull { item ->
        val itemKey = item.str("key")
        val turnTime = item.optJSONObject("turn")?.str("time").orEmpty()
        val body = item.optJSONObject("body") ?: return@mapNotNull null
        val kind = body.str("kind")
        val c = body.optJSONObject("content") ?: return@mapNotNull null
        when (kind) {
            "group" -> {
                val summary = c.str("summary").ifEmpty { c.str("title") }
                val title = c.str("title")
                val rows = c.optJSONArray("rows").objects().mapIndexedNotNull { idx, r ->
                    val rk = r.str("kind")
                    val rc = r.optJSONObject("content") ?: return@mapIndexedNotNull null
                    if (rk == "thought") {
                        val first = rc.str("first").ifEmpty { plain(rc.str("text")).lineSequence().firstOrNull().orEmpty() }
                        if (first.isEmpty()) return@mapIndexedNotNull null
                        HistoryStepRow(
                            rowKey = "$itemKey:t:$idx",
                            isThought = true,
                            title = first,
                            subtitle = "",
                            call = plain(rc.str("text")),
                            result = "",
                            failed = false,
                            brief = rc.optBoolean("brief"),
                            entries = rc.optJSONArray("entries").longs(),
                        )
                    } else {
                        val name = rc.str("name")
                        val hint = rc.str("hint")
                        val meta = rc.str("meta")
                        val head = listOf(name, hint).filter { it.isNotEmpty() }.joinToString(" · ").ifEmpty { rc.str("said") }
                        if (head.isEmpty()) return@mapIndexedNotNull null
                        HistoryStepRow(
                            rowKey = "$itemKey:s:$idx",
                            isThought = false,
                            title = head,
                            subtitle = meta,
                            call = rc.str("call"),
                            result = rc.str("result"),
                            failed = rc.optBoolean("failed"),
                            brief = rc.optBoolean("brief"),
                            entries = rc.optJSONArray("entries").longs(),
                        )
                    }
                }
                HistoryEntryItem(
                    key = itemKey,
                    kind = "group",
                    turnTime = turnTime,
                    title = summary.ifEmpty { s(R.string.history_step_fallback) },
                    detail = if (title.isNotEmpty() && title != summary) title else "",
                    failed = c.optInt("failures", 0) > 0,
                    failures = c.optInt("failures", 0),
                    pending = c.optInt("pending", 0),
                    rows = rows,
                )
            }
            "post" -> {
                val txt = plain(c.str("text"))
                val first = txt.lineSequence().firstOrNull { it.isNotBlank() }.orEmpty()
                val ends = when (c.str("ends")) {
                    "done" -> s(R.string.history_post_done)
                    "human" -> s(R.string.history_post_human)
                    else -> if (c.optBoolean("unsent")) s(R.string.history_post_unsent) else s(R.string.history_post_sent)
                }
                HistoryEntryItem(
                    key = itemKey,
                    kind = "post",
                    turnTime = turnTime,
                    title = ends,
                    detail = first.ifEmpty { txt },
                    failed = c.optBoolean("failed"),
                    failures = if (c.optBoolean("failed")) 1 else 0,
                    pending = 0,
                    rows = emptyList(),
                )
            }
            "mark" -> {
                val txt = c.str("text")
                val waitWhat = c.optJSONObject("wait")?.str("what").orEmpty()
                HistoryEntryItem(
                    key = itemKey,
                    kind = "mark",
                    turnTime = turnTime,
                    title = txt.ifEmpty { s(R.string.history_mark_fallback) },
                    detail = waitWhat,
                    failed = false,
                    failures = 0,
                    pending = 0,
                    rows = emptyList(),
                )
            }
            "text" -> {
                val line = c.str("line").ifEmpty { plain(c.str("text")).lineSequence().firstOrNull().orEmpty() }
                if (line.isEmpty()) return@mapNotNull null
                HistoryEntryItem(
                    key = itemKey,
                    kind = "text",
                    turnTime = turnTime,
                    title = if (c.optBoolean("subagent")) s(R.string.history_subagent) else s(R.string.history_thought),
                    detail = plain(c.str("text")),
                    failed = false,
                    failures = 0,
                    pending = 0,
                    rows = emptyList(),
                )
            }
            "received" -> {
                val msgs = c.optJSONArray("messages").objects()
                val tasks = c.optJSONArray("tasks").objects()
                val firstMsg = msgs.firstOrNull()?.let { m ->
                    val who = m.optJSONObject("from")?.str("name").orEmpty()
                    val bodyTxt = plain(m.str("text")).lineSequence().firstOrNull().orEmpty()
                    if (who.isNotEmpty() && bodyTxt.isNotEmpty()) "$who: $bodyTxt" else bodyTxt.ifEmpty { who }
                }.orEmpty()
                val firstTask = tasks.firstOrNull()?.str("text").orEmpty()
                val note = c.str("note")
                val detail = listOf(firstTask, firstMsg, note).firstOrNull { it.isNotEmpty() }.orEmpty()
                if (detail.isEmpty()) return@mapNotNull null
                HistoryEntryItem(
                    key = itemKey,
                    kind = "received",
                    turnTime = turnTime,
                    title = if (tasks.isNotEmpty() && msgs.isEmpty()) s(R.string.history_bg_callback) else s(R.string.history_received),
                    detail = detail,
                    failed = tasks.any { it.optBoolean("failed") },
                    failures = 0,
                    pending = 0,
                    rows = emptyList(),
                )
            }
            else -> null
        }
    }
    return HistoryData(
        items = items,
        live = live,
        phaseText = phaseText,
        usageLine = usageLine,
        edge = v.str("edge"),
        loaded = v.optBoolean("loaded"),
        more = v.optBoolean("more"),
        older = v.str("older"),
        failed = v.str("failed"),
    )
}

data class StationMeter(
    val shortLabel: String,
    val remaining: String,
    val level: String,
)

data class StationStatusRow(
    val station: String,
    val name: String,
    val online: Boolean,
    val reconnecting: Boolean,
    val stateText: String,
    val summary: String,
    val wayPath: String,
    val version: String,
    val runningAgents: Int,
    val totalSessions: Int,
    val meters: List<StationMeter>,
    val problems: List<String>,
)

fun stationsOf(value: Any?): List<StationStatusRow> {
    val arr = value as? JSONArray ?: return emptyList()
    return arr.objects().mapNotNull { o ->
        val station = o.str("station")
        val name = o.str("name").ifEmpty { o.str("id") }
        if (station.isEmpty() && name.isEmpty()) return@mapNotNull null
        val counts = o.optJSONObject("overview")?.optJSONObject("counts")
        val meters = o.optJSONObject("host")?.optJSONArray("meters").objects().mapNotNull { m ->
            val rem = m.str("remaining").ifEmpty { m.str("value") }
            val lbl = m.str("short").ifEmpty { m.str("label") }
            if (rem.isEmpty() && lbl.isEmpty()) null else StationMeter(lbl, rem, m.str("level"))
        }
        val problems = o.optJSONArray("problems").objects().mapNotNull { p ->
            p.str("text").takeIf { it.isNotEmpty() }
        }
        StationStatusRow(
            station = station,
            name = name,
            online = o.optBoolean("online"),
            reconnecting = o.optBoolean("reconnecting"),
            stateText = o.str("stateText"),
            summary = o.str("summary"),
            wayPath = o.optJSONObject("way")?.str("path").orEmpty(),
            version = o.str("version"),
            runningAgents = counts?.optInt("running", 0) ?: 0,
            totalSessions = counts?.optInt("sessions", 0) ?: 0,
            meters = meters,
            problems = problems,
        )
    }
}

data class JobStopAction(
    val call: String,
    val word: String,
    val screen: String,
    val terminal: String,
    val view: String,
)

data class LongJobItem(
    val id: String,
    val station: String,
    val stationName: String,
    val name: String,
    val state: String,
    val tone: String,
    val service: Boolean,
    val age: String,
    val whereText: String,
    val word: String,
    val stop: JobStopAction?,
)

data class LongJobGroup(
    val key: String,
    val head: String,
    val jobs: List<LongJobItem>,
)

data class LongJobsData(
    val groups: List<LongJobGroup>,
    val otherGroups: List<LongJobGroup>,
    val otherCount: Int,
)

private fun parseJobGroupArray(arr: JSONArray?): List<LongJobGroup> = arr.objects().mapNotNull { g ->
    val head = g.str("head")
    val jobs = g.optJSONArray("jobs").objects().mapNotNull { j ->
        val id = j.str("id")
        val name = j.str("name").ifEmpty { id }
        if (name.isEmpty()) return@mapNotNull null
        val stopObj = j.optJSONObject("stop")
        val stop = stopObj?.let { st ->
            val call = st.str("call")
            if (call.isEmpty()) null else JobStopAction(
                call = call,
                word = st.str("word").ifEmpty { s(R.string.stop) },
                screen = st.str("screen"),
                terminal = st.str("terminal"),
                view = st.str("view"),
            )
        }
        LongJobItem(
            id = id,
            station = j.str("station"),
            stationName = j.str("stationName"),
            name = name,
            state = j.str("state"),
            tone = j.str("tone"),
            service = j.optBoolean("service"),
            age = j.str("age"),
            whereText = j.str("whereText"),
            word = j.str("word"),
            stop = stop,
        )
    }
    if (jobs.isEmpty()) null else LongJobGroup(g.str("key"), head, jobs)
}

fun longJobsOf(value: Any?): LongJobsData? {
    val v = value as? JSONObject ?: return null
    return LongJobsData(
        groups = parseJobGroupArray(v.optJSONArray("groups")),
        otherGroups = parseJobGroupArray(v.optJSONArray("otherGroups")),
        otherCount = v.optInt("otherCount", 0),
    )
}

private val CODE_FENCE = Regex("(?m)^```([a-zA-Z0-9_+#.-]*)[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*$|\\z)")

/** Splits Markdown into prose paragraphs and collapsible fenced code blocks. */
fun parseBlocks(md: String): List<TextBlock> {
    if (md.isBlank()) return emptyList()
    val out = mutableListOf<TextBlock>()
    var cursor = 0
    for (m in CODE_FENCE.findAll(md)) {
        if (m.range.first > cursor) {
            val prose = plain(md.substring(cursor, m.range.first))
            if (prose.isNotBlank()) out.add(TextBlock.Prose(prose))
        }
        val lang = m.groupValues[1].trim()
        val rawCode = m.groupValues[2].trimEnd('\n', '\r')
        if (rawCode.isNotBlank()) {
            val lines = rawCode.count { it == '\n' } + 1
            out.add(TextBlock.Code(lang = lang, code = rawCode, lineCount = lines))
        }
        cursor = m.range.last + 1
    }
    if (cursor < md.length) {
        val tail = plain(md.substring(cursor))
        if (tail.isNotBlank()) out.add(TextBlock.Prose(tail))
    }
    return out
}

/** Markdown made readable on a small face: marks taken off, links as their words. */
fun plain(md: String): String = md
    .replace(Regex("```[a-zA-Z0-9_+#.-]*\\n?"), "")
    .replace(Regex("!\\[([^\\]]*)]\\([^)]+\\)")) { m ->
        val alt = m.groupValues[1].trim()
        if (alt.isEmpty()) "" else s(R.string.plain_image_alt, alt)
    }
    .replace(Regex("\\[([^\\]]+)]\\([^)]+\\)"), "$1")
    .replace(Regex("[*`]{1,3}"), "")
    .replace(Regex("(?<!\\w)_{1,3}|_{1,3}(?!\\w)"), "")
    .replace(Regex("^#{1,6}\\s*", RegexOption.MULTILINE), "")
    .replace(Regex("\\n{3,}"), "\n\n")
    .trim()
