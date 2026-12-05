package fail.still.watch

import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.ListHeader
import androidx.wear.compose.material.Text
import kotlinx.coroutines.launch
import org.json.JSONObject

internal val Green = Color(0xFF4CAF6A)
private val CodeBg = Color(0xFF141619)

// --- #7: Secondary filter menu (status + on-demand `projects` topic) ---

@Composable
internal fun FilterMenuScreen(
    workspace: String,
    statusFilter: StatusFilter,
    projectFilter: String?,
    onSelectStatus: (StatusFilter) -> Unit,
    onSelectProject: (String?) -> Unit,
    onReset: () -> Unit,
    onDone: () -> Unit,
) {
    val (value, err) = followState(JSONObject().put("topic", "projects").put("scope", workspace))
    val data = remember(value) { projectsOf(value) }
    val state = rememberScalingLazyListState()
    val hasFilter = statusFilter != StatusFilter.ALL || projectFilter != null

    Page(state) {
        item { ListHeader { Text(s(R.string.filter_title), maxLines = 1) } }
        if (hasFilter) {
            item(key = "filter_reset") {
                CompactChip(
                    onClick = onReset,
                    label = { Text(s(R.string.filter_reset_all), fontSize = 11.sp) },
                    colors = ChipDefaults.outlinedChipColors(contentColor = Orange),
                    border = ChipDefaults.outlinedChipBorder(borderColor = Orange),
                )
            }
        }
        item(key = "sec_status") { Section(s(R.string.filter_by_status), Faint) }
        item(key = "status_row_1") {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
                StatusFilterTile(
                    label = StatusFilter.ALL.label,
                    selected = statusFilter == StatusFilter.ALL,
                    dotColor = null,
                    onClick = { onSelectStatus(StatusFilter.ALL) },
                    modifier = Modifier.weight(1f),
                )
                StatusFilterTile(
                    label = StatusFilter.NEED.label,
                    selected = statusFilter == StatusFilter.NEED,
                    dotColor = Amber,
                    onClick = { onSelectStatus(StatusFilter.NEED) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
        item(key = "status_row_2") {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
                StatusFilterTile(
                    label = StatusFilter.BUSY.label,
                    selected = statusFilter == StatusFilter.BUSY,
                    dotColor = Color(0xFF60A5FA),
                    onClick = { onSelectStatus(StatusFilter.BUSY) },
                    modifier = Modifier.weight(1f),
                )
                StatusFilterTile(
                    label = StatusFilter.WATCHING.label,
                    selected = statusFilter == StatusFilter.WATCHING,
                    dotColor = Green,
                    onClick = { onSelectStatus(StatusFilter.WATCHING) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
        item(key = "status_row_3") {
            Box(modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
                StatusFilterTile(
                    label = StatusFilter.ARCHIVED.label,
                    selected = statusFilter == StatusFilter.ARCHIVED,
                    dotColor = null,
                    onClick = { onSelectStatus(StatusFilter.ARCHIVED) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        item(key = "sec_project") { Section(s(R.string.filter_by_project), Faint) }
        if (err != null) item { Note(err, Amber) }
        else if (data == null) item { CircularProgressIndicator() }

        item(key = "proj_all") {
            val selected = projectFilter == null
            Chip(
                onClick = { onSelectProject(null) },
                modifier = Modifier.fillMaxWidth(),
                label = { Text(s(R.string.filter_all_projects), maxLines = 1) },
                secondaryLabel = data?.let { d ->
                    { Text(s(R.string.filter_total_chats, d.total), fontSize = 11.sp) }
                },
                colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
            )
        }
        if (data != null && data.unclassifiedCount > 0) {
            item(key = "proj_unclassified") {
                val selected = projectFilter == ""
                Chip(
                    onClick = { onSelectProject("") },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(s(R.string.unclassified), maxLines = 1) },
                    secondaryLabel = { Text(s(R.string.filter_total_chats, data.unclassifiedCount), fontSize = 11.sp) },
                    colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                )
            }
        }
        if (data != null) {
            for (p in data.items) {
                item(key = "proj:${p.name}") {
                    val selected = projectFilter == p.name
                    val meta = buildList {
                        add(s(R.string.filter_proj_count, p.chatCount))
                        if (p.askingCount > 0) add(s(R.string.filter_proj_pending, p.askingCount))
                        if (p.runningCount > 0) add(s(R.string.filter_proj_running, p.runningCount))
                        if (p.alertCount > 0) add(s(R.string.filter_proj_alert, p.alertCount))
                    }.joinToString(" · ")
                    Chip(
                        onClick = { onSelectProject(p.name) },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(p.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        secondaryLabel = { Text(meta, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) },
                        colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                    )
                }
            }
        }
        item {
            CompactChip(
                onClick = onDone,
                label = { Text(s(R.string.back), fontSize = 12.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}

@Composable
private fun StatusFilterTile(
    label: String,
    selected: Boolean,
    dotColor: Color?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .height(36.dp)
            .clip(RoundedCornerShape(15.dp))
            .background(if (selected) Orange else Color(0xFF1B1D22))
            .border(1.dp, if (selected) Orange else Color(0xFF2A2E37), RoundedCornerShape(15.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (dotColor != null) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(if (selected) Color.White else dotColor),
            )
        }
        Text(
            label,
            color = if (selected) Color.White else Color(0xFFD1D5DB),
            fontSize = 11.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

// --- #6: Lazy-loaded agent execution steps (`history` + `agentCard` topics subscribed ONLY while open) ---

@Composable
internal fun HistoryScreen(
    station: String,
    agentKey: String,
    chatTitle: String,
    onDone: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val state = rememberScalingLazyListState()
    val (histVal, histErr) = followState(JSONObject().put("topic", "history").put("station", station).put("key", agentKey))
    val cardVal = follow(JSONObject().put("topic", "agentCard").put("station", station).put("key", agentKey))

    val history = remember(histVal, L10n.langTag) { historyOf(histVal) }
    val brief = remember(cardVal) { agentBriefOf(cardVal) }

    val expandedGroups = remember(agentKey) { mutableStateMapOf<String, Boolean>() }
    val expandedRows = remember(agentKey) { mutableStateMapOf<String, Boolean>() }
    val detailLoading = remember(agentKey) { mutableStateMapOf<String, Boolean>() }
    var loadingOlder by remember(agentKey) { mutableStateOf(false) }
    var error by remember(agentKey) { mutableStateOf<String?>(null) }

    Page(state) {
        item { ListHeader { Text(s(R.string.history_title), maxLines = 1) } }
        if (chatTitle.isNotEmpty()) {
            item { Note(chatTitle, Faint) }
        }
        if (histErr != null) item { Note(histErr, Amber) }
        else if (history == null && brief == null) item { CircularProgressIndicator() }

        // Live phase & current running steps
        val phaseText = history?.phaseText.orEmpty().ifEmpty { brief?.workLine.orEmpty() }
        if (phaseText.isNotEmpty()) {
            item(key = "phase") {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp)
                        .border(1.dp, Orange, RoundedCornerShape(12.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                ) {
                    Text(phaseText, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = Orange)
                    history?.live?.forEach { line ->
                        Text("• $line", fontSize = 11.sp, color = Color.White, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }

        // Context / cost / usage summary
        val metaLine = listOf(
            brief?.contextText.orEmpty(),
            brief?.cost.orEmpty().ifEmpty { history?.usageLine.orEmpty() },
        ).filter { it.isNotEmpty() }.joinToString(" · ")
        if (metaLine.isNotEmpty()) {
            item(key = "usage") { Note(metaLine, Faint) }
        }

        // Agent checklist (plan)
        if (brief != null && brief.plan.isNotEmpty()) {
            item(key = "plan_hdr") { Section(brief.planText.ifEmpty { s(R.string.history_plan) }, Faint) }
            item(key = "plan_box") {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp)
                        .background(Bubble, RoundedCornerShape(12.dp))
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    for (step in brief.plan) {
                        val (mark, color) = when (step.status) {
                            "completed", "done" -> "✓" to Green
                            "in_progress", "running" -> "▶" to Orange
                            else -> "○" to Faint
                        }
                        Text("$mark ${step.text}", fontSize = 11.sp, color = color, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }

        // Running sub-tasks / sub-agents
        if (brief != null && brief.tasks.isNotEmpty()) {
            item(key = "tasks_hdr") { Section(s(R.string.history_tasks_fmt, brief.tasks.size), Faint) }
            for (tk in brief.tasks) {
                item(key = "task:${tk.id}") {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 4.dp)
                            .background(Bubble, RoundedCornerShape(10.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        if (tk.kindText.isNotEmpty()) Text(tk.kindText, fontSize = 10.sp, color = Amber)
                        Text(tk.text, fontSize = 11.sp, color = Color.White, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }

        error?.let { item { Note(it, Amber) } }

        // Execution history items (newest first for quick glance on a watch face)
        if (history != null) {
            if (history.failed.isNotEmpty()) {
                item { Note(s(R.string.history_read_failed, history.failed), Amber) }
            }
            val reversed = history.items.asReversed()
            if (reversed.isNotEmpty()) {
                item(key = "steps_hdr") { Section(s(R.string.history_recent_hdr), Faint) }
                for (it in reversed) {
                    item(key = "hist:${it.key}") {
                        val isGroup = it.kind == "group"
                        val groupOpen = expandedGroups[it.key] == true
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 4.dp)
                                .background(Bubble, RoundedCornerShape(12.dp))
                                .border(
                                    width = if (it.failed) 1.dp else 0.dp,
                                    color = if (it.failed) Red else Color.Transparent,
                                    shape = RoundedCornerShape(12.dp),
                                )
                                .clickable(enabled = isGroup || it.detail.length > 60) {
                                    expandedGroups[it.key] = !groupOpen
                                }
                                .padding(horizontal = 10.dp, vertical = 7.dp),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                val badge = when {
                                    it.failed -> "✗ "
                                    it.pending > 0 -> "⋯ "
                                    it.kind == "group" -> "⚙ "
                                    it.kind == "post" -> "↗ "
                                    it.kind == "received" -> "↙ "
                                    it.kind == "mark" -> "◈ "
                                    else -> "• "
                                }
                                Text(
                                    text = "$badge${it.title}",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = if (it.failed) Red else if (it.kind == "group") Color.White else Orange,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (it.turnTime.isNotEmpty()) {
                                    Text(it.turnTime, fontSize = 9.sp, color = Faint, modifier = Modifier.padding(start = 4.dp))
                                }
                            }
                            if (it.detail.isNotEmpty()) {
                                Text(
                                    text = it.detail,
                                    fontSize = 11.sp,
                                    color = if (isGroup) Faint else Color.White,
                                    maxLines = if (groupOpen) Int.MAX_VALUE else 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (isGroup && it.rows.isNotEmpty()) {
                                val hint = if (groupOpen) s(R.string.history_collapse_steps, it.rows.size) else s(R.string.history_expand_steps, it.rows.size)
                                Text(hint, fontSize = 10.sp, color = Orange)
                            }
                            if (isGroup && groupOpen) {
                                for (r in it.rows) {
                                    val rowOpen = expandedRows[r.rowKey] == true
                                    val isFetching = detailLoading[r.rowKey] == true
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(top = 3.dp)
                                            .background(CodeBg, RoundedCornerShape(8.dp))
                                            .border(1.dp, if (r.failed) Red else Line, RoundedCornerShape(8.dp))
                                            .clickable {
                                                val next = !rowOpen
                                                expandedRows[r.rowKey] = next
                                                if (next && r.brief && r.entries.isNotEmpty() && !isFetching) {
                                                    detailLoading[r.rowKey] = true
                                                    val from = r.entries.minOrNull() ?: 0L
                                                    val to = r.entries.maxOrNull() ?: from
                                                    scope.launch {
                                                        runCatching {
                                                            Core.call(
                                                                "history.detail",
                                                                JSONObject()
                                                                    .put("station", station)
                                                                    .put("key", agentKey)
                                                                    .put("from", from)
                                                                    .put("to", to),
                                                            )
                                                        }.onFailure { e ->
                                                            Log.w("sfwatch", "history.detail: $e")
                                                            error = e.message ?: s(R.string.history_detail_failed)
                                                        }
                                                        detailLoading.remove(r.rowKey)
                                                    }
                                                }
                                            }
                                            .padding(horizontal = 8.dp, vertical = 5.dp),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        val prefix = when {
                                            r.failed -> "✗ "
                                            r.isThought -> "💭 "
                                            else -> "› "
                                        }
                                        Text(
                                            text = "$prefix${r.title}",
                                            fontSize = 11.sp,
                                            color = if (r.failed) Red else if (r.isThought) Faint else Color.White,
                                            maxLines = if (rowOpen) 4 else 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (r.subtitle.isNotEmpty() && !rowOpen) {
                                            Text(r.subtitle, fontSize = 9.sp, color = Faint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                        if (rowOpen) {
                                            if (isFetching) {
                                                Text(s(R.string.history_loading_detail), fontSize = 10.sp, color = Amber)
                                            } else {
                                                if (r.call.isNotEmpty()) {
                                                    Text(
                                                        text = r.call.take(800) + if (r.call.length > 800) "\n…" else "",
                                                        fontSize = 10.sp,
                                                        fontFamily = if (r.isThought) FontFamily.Default else FontFamily.Monospace,
                                                        color = Color(0xFFD8DEE9),
                                                    )
                                                }
                                                if (r.result.isNotEmpty()) {
                                                    Text(
                                                        text = s(R.string.history_result_prefix, r.result.take(800) + if (r.result.length > 800) "\n…" else ""),
                                                        fontSize = 10.sp,
                                                        fontFamily = FontFamily.Monospace,
                                                        color = if (r.failed) Red else Faint,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } else if (history.loaded) {
                item { Note(history.edge.ifEmpty { s(R.string.history_empty) }, Faint) }
            }

            if (history.more) {
                item(key = "hist_older") {
                    val busyOlder = loadingOlder || history.older == "reading"
                    CompactChip(
                        onClick = {
                            loadingOlder = true
                            error = null
                            scope.launch {
                                runCatching {
                                    Core.call("history.older", JSONObject().put("station", station).put("key", agentKey))
                                }.onFailure { e ->
                                    Log.w("sfwatch", "history.older: $e")
                                    error = e.message ?: s(R.string.load_failed)
                                }
                                loadingOlder = false
                            }
                        },
                        enabled = !busyOlder,
                        label = { Text(if (busyOlder) s(R.string.loading_dots) else s(R.string.history_load_older), fontSize = 12.sp) },
                        colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                        border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                    )
                }
            } else if (history.edge.isNotEmpty() && reversed.isNotEmpty()) {
                item { Note(history.edge, Faint) }
            }
        }

        item {
            CompactChip(
                onClick = onDone,
                label = { Text(s(R.string.back_to_chat), fontSize = 12.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}

// --- #8: Station & long-running background job status screen (`stations` + `longJobs` topics) ---

@Composable
internal fun StatusScreen(
    workspace: String,
    onDone: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val state = rememberScalingLazyListState()
    val (stationsVal, stationsErr) = followState(JSONObject().put("topic", "stations").put("scope", workspace))
    val (jobsVal, jobsErr) = followState(JSONObject().put("topic", "longJobs").put("scope", workspace))

    val stations = remember(stationsVal) { stationsOf(stationsVal) }
    val longJobs = remember(jobsVal, L10n.langTag) { longJobsOf(jobsVal) }

    var confirmingJobKey by remember { mutableStateOf<String?>(null) }
    var stoppingJobKey by remember { mutableStateOf<String?>(null) }
    var actionErr by remember { mutableStateOf<String?>(null) }

    fun stopJob(j: LongJobItem) {
        val k = "${j.station}/${j.id}"
        stoppingJobKey = k
        confirmingJobKey = null
        actionErr = null
        scope.launch {
            runCatching {
                val custom = j.stop
                if (custom != null) {
                    val p = JSONObject().put("station", j.station)
                    if (custom.screen.isNotEmpty()) p.put("screen", custom.screen)
                    if (custom.terminal.isNotEmpty()) p.put("terminal", custom.terminal)
                    if (custom.view.isNotEmpty()) p.put("view", custom.view)
                    Core.call(custom.call, p)
                } else {
                    Core.call("job.stop", JSONObject().put("station", j.station).put("id", j.id))
                }
            }.onFailure { e ->
                Log.w("sfwatch", "stopJob: $e")
                actionErr = e.message ?: s(R.string.status_stop_failed)
            }
            stoppingJobKey = null
        }
    }

    Page(state) {
        item { ListHeader { Text(s(R.string.status_title), maxLines = 1) } }
        actionErr?.let { item { Note(it, Amber) } }

        item(key = "sec_stations") { Section(s(R.string.status_stations_hdr, stations.size), Faint) }
        if (stationsErr != null) item { Note(stationsErr, Amber) }
        else if (stationsVal == null) item { CircularProgressIndicator() }
        else if (stations.isEmpty()) item { Note(s(R.string.status_no_stations), Faint) }

        for (st in stations) {
            item(key = "st:${st.station}") {
                val statusColor = when {
                    !st.online -> Red
                    st.reconnecting -> Amber
                    st.problems.isNotEmpty() -> Amber
                    else -> Green
                }
                val dot = if (st.online) "●" else "○"
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp)
                        .background(Bubble, RoundedCornerShape(12.dp))
                        .border(1.dp, if (!st.online || st.problems.isNotEmpty()) statusColor else Line, RoundedCornerShape(12.dp))
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(
                            text = "$dot ${st.name}",
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = Color.White,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        val stateWord = st.stateText.ifEmpty { if (st.online) s(R.string.status_online) else s(R.string.status_offline) }
                        Text(stateWord, fontSize = 10.sp, color = statusColor)
                    }
                    val sub = buildList {
                        if (st.online && st.runningAgents > 0) add(s(R.string.status_running_agents, st.runningAgents))
                        if (st.wayPath.isNotEmpty()) add(st.wayPath)
                        if (st.version.isNotEmpty()) add("v${st.version}")
                    }.joinToString(" · ")
                    if (sub.isNotEmpty()) {
                        Text(sub, fontSize = 10.sp, color = Faint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    } else if (st.summary.isNotEmpty()) {
                        Text(st.summary, fontSize = 10.sp, color = Faint, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    if (st.meters.isNotEmpty()) {
                        val meterLine = st.meters.take(3).joinToString(" · ") { m ->
                            if (m.shortLabel.isNotEmpty() && !m.remaining.contains(m.shortLabel)) "${m.shortLabel} ${m.remaining}" else m.remaining
                        }
                        Text(meterLine, fontSize = 10.sp, color = Color(0xFFD8DEE9), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    for (prob in st.problems.take(2)) {
                        Text("⚠ $prob", fontSize = 10.sp, color = Amber, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }

        val allGroups = (longJobs?.groups.orEmpty()) + (longJobs?.otherGroups.orEmpty())
        val totalJobs = allGroups.sumOf { it.jobs.size }
        item(key = "sec_jobs") { Section(s(R.string.status_jobs_hdr, totalJobs), Faint) }
        if (jobsErr != null) item { Note(jobsErr, Amber) }
        else if (jobsVal == null) item { CircularProgressIndicator() }
        else if (totalJobs == 0) item { Note(s(R.string.status_no_jobs), Faint) }

        for (grp in allGroups) {
            item(key = "grp:${grp.key}:${grp.head}") { Note(grp.head, Faint) }
            for (j in grp.jobs) {
                val jobKey = "${j.station}/${j.id}"
                val confirming = confirmingJobKey == jobKey
                val stopping = stoppingJobKey == jobKey
                item(key = "job:$jobKey") {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 4.dp)
                            .background(Bubble, RoundedCornerShape(12.dp))
                            .border(1.dp, if (j.tone == "fail") Red else Line, RoundedCornerShape(12.dp))
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(
                                text = j.name,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = Color.White,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (j.age.isNotEmpty()) {
                                Text(j.age, fontSize = 10.sp, color = Orange, modifier = Modifier.padding(start = 4.dp))
                            }
                        }
                        if (j.whereText.isNotEmpty()) {
                            Text(j.whereText, fontSize = 10.sp, color = Faint, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        val stopWord = j.stop?.word ?: s(R.string.status_stop_job)
                        if (stopping) {
                            Text(s(R.string.status_stopping), fontSize = 10.sp, color = Amber)
                        } else if (confirming) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                                CompactChip(
                                    onClick = { stopJob(j) },
                                    label = { Text(s(R.string.status_confirm_stop), fontSize = 10.sp) },
                                    colors = ChipDefaults.primaryChipColors(backgroundColor = Red),
                                    modifier = Modifier.weight(1f),
                                )
                                CompactChip(
                                    onClick = { confirmingJobKey = null },
                                    label = { Text(s(R.string.cancel), fontSize = 10.sp) },
                                    colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                                    border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        } else if (j.station.isNotEmpty() && j.id.isNotEmpty()) {
                            CompactChip(
                                onClick = { confirmingJobKey = jobKey },
                                label = { Text(stopWord, fontSize = 10.sp) },
                                colors = ChipDefaults.outlinedChipColors(contentColor = Red),
                                border = ChipDefaults.outlinedChipBorder(borderColor = Red),
                            )
                        }
                    }
                }
            }
        }

        item {
            CompactChip(
                onClick = onDone,
                label = { Text(s(R.string.back_to_list), fontSize = 12.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}
