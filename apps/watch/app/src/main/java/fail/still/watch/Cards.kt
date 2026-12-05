package fail.still.watch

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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.wear.compose.foundation.lazy.ScalingLazyListScope
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.Text
import org.json.JSONObject

private const val LONG_TEXT_THRESHOLD = 280
private const val LONG_TEXT_PREVIEW = 240
private val CodeBg = Color(0xFF121316)

/** Renders message prose and collapsible fenced code blocks, folding long prose with an inline toggle. */
@Composable
internal fun EntryBlocksContent(seq: Long, blocks: List<TextBlock>, fallbackText: String) {
    if (blocks.isEmpty()) {
        if (fallbackText.isNotBlank()) {
            CollapsibleProse(key = "fb:$seq", text = fallbackText)
        }
        return
    }
    val totalProseChars = remember(blocks) {
        blocks.filterIsInstance<TextBlock.Prose>().sumOf { it.text.length }
    }
    val hasLongProse = totalProseChars > LONG_TEXT_THRESHOLD
    var expandedAll by remember(seq) { mutableStateOf(false) }

    if (hasLongProse && !expandedAll) {
        var remaining = LONG_TEXT_PREVIEW
        for ((idx, block) in blocks.withIndex()) {
            when (block) {
                is TextBlock.Prose -> {
                    if (remaining > 0) {
                        val shown = if (block.text.length > remaining) {
                            block.text.take(remaining).trimEnd() + "…"
                        } else {
                            block.text
                        }
                        remaining -= block.text.length
                        Text(
                            shown,
                            fontSize = 13.sp,
                            color = Color.White,
                            modifier = Modifier.padding(top = if (idx == 0) 0.dp else 4.dp),
                        )
                    }
                }
                is TextBlock.Code -> {
                    CollapsibleCodeBlock(seq = seq, idx = idx, block = block)
                }
            }
        }
        Text(
            s(R.string.expand_prose, totalProseChars),
            fontSize = 11.sp,
            color = Orange,
            fontWeight = FontWeight.Medium,
            modifier = Modifier
                .padding(top = 5.dp)
                .clip(RoundedCornerShape(6.dp))
                .clickable { expandedAll = true }
                .padding(vertical = 2.dp),
        )
    } else {
        for ((idx, block) in blocks.withIndex()) {
            when (block) {
                is TextBlock.Prose -> Text(
                    block.text,
                    fontSize = 13.sp,
                    color = Color.White,
                    modifier = Modifier.padding(top = if (idx == 0) 0.dp else 4.dp),
                )
                is TextBlock.Code -> CollapsibleCodeBlock(seq = seq, idx = idx, block = block)
            }
        }
        if (hasLongProse) {
            Text(
                s(R.string.collapse_prose),
                fontSize = 11.sp,
                color = Faint,
                modifier = Modifier
                    .padding(top = 4.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .clickable { expandedAll = false }
                    .padding(vertical = 2.dp),
            )
        }
    }
}

@Composable
private fun CollapsibleProse(key: String, text: String) {
    val isLong = text.length > LONG_TEXT_THRESHOLD
    var expanded by remember(key) { mutableStateOf(false) }
    val shown = if (isLong && !expanded) text.take(LONG_TEXT_PREVIEW).trimEnd() + "…" else text
    Text(shown, fontSize = 13.sp, color = Color.White)
    if (isLong) {
        Text(
            if (expanded) s(R.string.collapse_prose) else s(R.string.expand_prose, text.length),
            fontSize = 11.sp,
            color = if (expanded) Faint else Orange,
            fontWeight = FontWeight.Medium,
            modifier = Modifier
                .padding(top = 4.dp)
                .clickable { expanded = !expanded },
        )
    }
}

@Composable
private fun CollapsibleCodeBlock(seq: Long, idx: Int, block: TextBlock.Code) {
    var expanded by remember(seq, idx) { mutableStateOf(false) }
    val langTag = block.lang.ifEmpty { s(R.string.code_default_lang) }
    Column(
        modifier = Modifier
            .padding(top = 5.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(CodeBg)
            .border(1.dp, if (expanded) Orange.copy(alpha = 0.6f) else Line, RoundedCornerShape(8.dp))
            .clickable { expanded = !expanded }
            .padding(horizontal = 8.dp, vertical = 6.dp),
    ) {
        Text(
            if (expanded) s(R.string.code_collapse, langTag, block.lineCount)
            else s(R.string.code_expand, langTag, block.lineCount),
            fontSize = 10.sp,
            color = if (expanded) Orange else Amber,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (expanded) {
            Text(
                block.code,
                fontSize = 11.sp,
                lineHeight = 14.sp,
                fontFamily = FontFamily.Monospace,
                color = Color(0xFFE6EDF3),
                modifier = Modifier.padding(top = 4.dp),
            )
        } else {
            val firstLine = block.code.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
            if (firstLine.isNotEmpty()) {
                Text(
                    firstLine,
                    fontSize = 10.sp,
                    fontFamily = FontFamily.Monospace,
                    color = Faint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
    }
}

/** Outgoing message bubble with live status, error text, retry and cancel actions. */
@Composable
internal fun OutboxBubble(
    item: OutboxItem,
    busy: Boolean,
    onRetry: () -> Unit,
    onDiscard: () -> Unit,
) {
    val failed = item.state == "failed"
    val statusText = when {
        failed -> s(R.string.outbox_failed)
        item.waits.isNotEmpty() -> item.waits
        item.state == "sent" -> s(R.string.outbox_sent_syncing)
        else -> s(R.string.sending_dots)
    }
    val statusColor = when {
        failed -> Red
        item.waits.isNotEmpty() -> Amber
        else -> Faint
    }
    val borderColor = if (failed) Red.copy(alpha = 0.8f) else if (item.waits.isNotEmpty()) Amber.copy(alpha = 0.6f) else Line
    val canRetry = failed && !item.finalFail && item.id.isNotEmpty()
    val canDiscard = ((failed && !item.unsure) || item.held) && item.id.isNotEmpty()

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp)
            .background(Mine, RoundedCornerShape(12.dp))
            .border(1.dp, borderColor, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Text(
            s(R.string.outbox_me, statusText),
            fontSize = 10.sp,
            color = statusColor,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (item.blocks.isNotEmpty() || item.text.isNotBlank()) {
            EntryBlocksContent(seq = -(item.id.hashCode().toLong()), blocks = item.blocks, fallbackText = item.text)
        }
        for (att in item.attachments) {
            val meta = formatBytes(att.size)
            val label = if (meta.isNotEmpty()) "📎 ${att.name} ($meta)" else "📎 ${att.name}"
            Text(
                label,
                fontSize = 11.sp,
                color = Faint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
        if (failed && item.error.isNotEmpty()) {
            Text(
                item.error,
                fontSize = 10.sp,
                color = Amber,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
        if (item.unsure && failed) {
            Text(
                s(R.string.outbox_timeout_hint),
                fontSize = 10.sp,
                color = Faint,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
        if (canRetry || canDiscard) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            ) {
                if (canRetry) {
                    CompactChip(
                        onClick = onRetry,
                        enabled = !busy,
                        label = { Text(s(R.string.retry), fontSize = 11.sp) },
                        colors = ChipDefaults.primaryChipColors(backgroundColor = Orange),
                        modifier = Modifier.weight(1f),
                    )
                }
                if (canDiscard) {
                    CompactChip(
                        onClick = onDiscard,
                        enabled = !busy,
                        label = { Text(s(R.string.cancel), fontSize = 11.sp) },
                        colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                        border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

/** Appends decision cards (options / text reply / approvals / dismiss) to ChatScreen's ScalingLazyColumn. */
internal fun ScalingLazyListScope.addDecisionAndAskItems(
    workspace: String,
    station: String,
    effectiveThread: Long,
    opened: Opened,
    busy: String?,
    onAct: (what: String, callName: String, params: JSONObject) -> Unit,
    onReplyCard: (seq: Long, placeholder: String) -> Unit,
) {
    val card = opened.decisionCard
    if (card != null && effectiveThread > 0L) {
        when {
            card.isSpecialAsk -> addApprovalCardItems(
                prefix = "dec",
                workspace = workspace,
                station = station,
                effectiveThread = effectiveThread,
                card = card,
                allowDismiss = true,
                busy = busy,
                onAct = onAct,
            )
            card.options.isNotEmpty() -> {
                item(key = "sec_opt") { Section(card.assigneeText.ifEmpty { s(R.string.decision_choose) }, Amber) }
                for ((idx, o) in card.options.sortedBy { it.recommended }.withIndex()) {
                    item(key = "opt:${card.seq}:$idx") {
                        val callName = if (o.closes) "decision.close" else "decision.answer"
                        Chip(
                            onClick = {
                                onAct(
                                    o.label,
                                    callName,
                                    JSONObject()
                                        .put("station", station)
                                        .put("thread", effectiveThread)
                                        .put("seq", card.seq)
                                        .put("option", o.label),
                                )
                            },
                            enabled = busy == null,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text(o.label, maxLines = 2) },
                            secondaryLabel = if (o.detail.isNotEmpty()) ({ Text(o.detail, maxLines = 2, fontSize = 11.sp) }) else null,
                            colors = if (o.recommended) ChipDefaults.primaryChipColors(
                                backgroundColor = Amber,
                                contentColor = Color.Black,
                                secondaryContentColor = Color.Black,
                            ) else ChipDefaults.outlinedChipColors(contentColor = Color.White),
                            border = if (o.recommended) ChipDefaults.chipBorder() else ChipDefaults.outlinedChipBorder(borderColor = Amber),
                        )
                    }
                }
                item(key = "dismiss_opt:${card.seq}") {
                    CompactChip(
                        onClick = {
                            onAct(
                                s(R.string.act_dismiss_card),
                                "decision.dismiss",
                                JSONObject().put("station", station).put("thread", effectiveThread).put("seq", card.seq),
                            )
                        },
                        enabled = busy == null,
                        label = { Text(s(R.string.decision_dismiss), fontSize = 11.sp) },
                        colors = ChipDefaults.childChipColors(contentColor = Faint),
                    )
                }
            }
            card.type == "text" -> {
                item(key = "sec_txt") { Section(card.assigneeText.ifEmpty { s(R.string.decision_input) }, Amber) }
                item(key = "txt_reply:${card.seq}") {
                    Chip(
                        onClick = { onReplyCard(card.seq, card.placeholder) },
                        enabled = busy == null,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(s(R.string.decision_fill_reply), maxLines = 1) },
                        secondaryLabel = if (card.placeholder.isNotEmpty()) {
                            { Text(card.placeholder, maxLines = 2, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) }
                        } else {
                            { Text(s(R.string.decision_answer_card), fontSize = 11.sp) }
                        },
                        colors = ChipDefaults.primaryChipColors(
                            backgroundColor = Amber,
                            contentColor = Color.Black,
                            secondaryContentColor = Color.Black,
                        ),
                    )
                }
                item(key = "dismiss_txt:${card.seq}") {
                    CompactChip(
                        onClick = {
                            onAct(
                                s(R.string.act_dismiss_card),
                                "decision.dismiss",
                                JSONObject().put("station", station).put("thread", effectiveThread).put("seq", card.seq),
                            )
                        },
                        enabled = busy == null,
                        label = { Text(s(R.string.decision_dismiss), fontSize = 11.sp) },
                        colors = ChipDefaults.childChipColors(contentColor = Faint),
                    )
                }
            }
        }
    } else if (opened.stateAsk > 0L && effectiveThread > 0L) {
        item(key = "dismiss_state:${opened.stateAsk}") {
            CompactChip(
                onClick = {
                    onAct(
                        s(R.string.act_dismiss_reminder),
                        "decision.dismiss",
                        JSONObject().put("station", station).put("thread", effectiveThread).put("seq", opened.stateAsk),
                    )
                },
                enabled = busy == null,
                label = { Text(s(R.string.decision_dismiss_need), fontSize = 11.sp) },
                colors = ChipDefaults.outlinedChipColors(contentColor = Faint),
                border = ChipDefaults.outlinedChipBorder(borderColor = Line),
            )
        }
    }

    // Extra open approval cards embedded in messages (e.g. concurrent rig/phone/vault/password asks)
    for (ask in opened.pendingAsks) {
        addApprovalCardItems(
            prefix = "ask_${ask.seq}",
            workspace = workspace,
            station = station,
            effectiveThread = effectiveThread,
            card = ask,
            allowDismiss = false,
            busy = busy,
            onAct = onAct,
        )
    }
}

private fun ScalingLazyListScope.addApprovalCardItems(
    prefix: String,
    workspace: String,
    station: String,
    effectiveThread: Long,
    card: PendingCard,
    allowDismiss: Boolean,
    busy: String?,
    onAct: (what: String, callName: String, params: JSONObject) -> Unit,
) {
    card.rigAsk?.let { rig ->
        val pending = rig.status.isEmpty()
        val target = if (rig.deviceName.isNotEmpty()) "${rig.name} · ${rig.deviceName}" else rig.name
        val duration = formatDuration(rig.timeoutSeconds, rig.timeoutKind)
        val summary = rig.reason.ifEmpty { rig.why }.ifEmpty { s(R.string.rig_fallback_summary, target.ifEmpty { s(R.string.rig_fallback_target) }) }
        val details = buildList {
            if (target.isNotEmpty()) add(s(R.string.rig_target) to target)
            if (duration.isNotEmpty()) add(s(R.string.rig_duration) to duration)
            if (rig.why.isNotEmpty() && rig.why != summary) add(s(R.string.card_note) to rig.why)
            if (rig.reason.length > 42) add(s(R.string.card_full_reason) to rig.reason)
        }
        item(key = "$prefix:rig_card") {
            CompactApprovalCard(
                cardKey = "$prefix:rig",
                badge = if (pending) s(R.string.rig_badge_pending) else s(R.string.rig_badge_done, rig.status),
                pending = pending,
                summary = if (target.isNotEmpty() && !summary.contains(target)) s(R.string.rig_summary_fmt, target, summary) else summary,
                hint = if (duration.isNotEmpty() && details.size <= 1) s(R.string.rig_duration_hint, duration) else "",
                details = details,
                detailToggleLabel = s(R.string.card_detail_toggle),
                command = "",
                primaryLabel = if (pending && rig.request.isNotEmpty()) s(R.string.card_allow) else null,
                secondaryLabel = if (pending && rig.request.isNotEmpty()) s(R.string.card_deny) else null,
                busy = busy != null,
                onPrimary = {
                    val p = JSONObject()
                        .put("station", station)
                        .put("request", rig.request)
                        .put("allow", true)
                        .put("timeoutKind", rig.timeoutKind)
                        .put("timeoutSeconds", rig.timeoutSeconds)
                        .put("ask", JSONObject(rig.rawJson))
                    onAct(s(R.string.act_rig_allow), "rig.decide", p)
                },
                onSecondary = {
                    val p = JSONObject()
                        .put("station", station)
                        .put("request", rig.request)
                        .put("allow", false)
                        .put("ask", JSONObject(rig.rawJson))
                    onAct(s(R.string.act_rig_deny), "rig.decide", p)
                },
            )
        }
        return
    }

    card.phoneAsk?.let { phone ->
        val pending = phone.status.isEmpty()
        val scopeLabel = if (phone.lasts == "chat") s(R.string.phone_scope_chat) else s(R.string.phone_scope_hour)
        val summary = phone.reason.ifEmpty { s(R.string.phone_fallback_summary) }
        val details = buildList {
            add(s(R.string.phone_scope_label) to scopeLabel)
            if (phone.reason.length > 42) add(s(R.string.card_full_reason) to phone.reason)
        }
        item(key = "$prefix:phone_card") {
            CompactApprovalCard(
                cardKey = "$prefix:phone",
                badge = if (pending) s(R.string.phone_badge_pending) else s(R.string.phone_badge_done, phone.status),
                pending = pending,
                summary = summary,
                hint = "",
                details = details,
                detailToggleLabel = s(R.string.card_detail_toggle),
                command = "",
                primaryLabel = if (pending && phone.request.isNotEmpty()) s(R.string.card_allow) else null,
                secondaryLabel = if (pending && phone.request.isNotEmpty()) s(R.string.card_deny) else null,
                busy = busy != null,
                onPrimary = {
                    val scopeVal = if (phone.lasts == "chat") "chat" else "hour"
                    onAct(
                        s(R.string.act_phone_allow),
                        "adb.decide",
                        JSONObject().put("station", station).put("request", phone.request).put("scope", scopeVal),
                    )
                },
                onSecondary = {
                    onAct(
                        s(R.string.act_phone_deny),
                        "adb.decide",
                        JSONObject().put("station", station).put("request", phone.request),
                    )
                },
            )
        }
        return
    }

    card.vaultAsk?.let { v ->
        val pending = v.status.isEmpty() && v.answer != "decided"
        val label = v.name.ifEmpty { s(R.string.vault_fallback_label) }
        val summary = v.reason.ifEmpty { s(R.string.vault_fallback_summary, label) }
        val details = buildList {
            add(s(R.string.vault_key_label) to label)
            if (v.mode.isNotEmpty()) add(s(R.string.vault_mode_label) to v.mode)
            if (v.howText.isNotEmpty()) add(s(R.string.card_note) to v.howText)
            if (v.reason.length > 42) add(s(R.string.card_full_reason) to v.reason)
        }
        item(key = "$prefix:vault_card") {
            CompactApprovalCard(
                cardKey = "$prefix:vault",
                badge = if (pending) s(R.string.vault_badge_pending) else s(R.string.vault_badge_done, v.status.ifEmpty { s(R.string.card_handled) }),
                pending = pending,
                summary = summary,
                hint = if (pending) s(R.string.card_approve_on_phone) else "",
                details = details,
                detailToggleLabel = if (v.command.isNotEmpty()) s(R.string.card_detail_toggle_cmd) else s(R.string.card_detail_toggle),
                command = v.command,
                primaryLabel = null,
                secondaryLabel = if (pending && v.request.isNotEmpty() && workspace.isNotEmpty()) s(R.string.card_deny_request) else null,
                secondaryDestructive = true,
                busy = busy != null,
                onPrimary = {},
                onSecondary = {
                    onAct(
                        s(R.string.act_vault_deny),
                        "vault.deny",
                        JSONObject().put("workspace", workspace).put("request", v.request),
                    )
                },
            )
        }
        return
    }

    card.passwordAsk?.let { p ->
        val pending = p.status.isEmpty() && p.answer != "decided"
        val label = p.query.ifEmpty { p.uri }.ifEmpty { s(R.string.pw_fallback_label) }
        val summary = p.reason.ifEmpty { s(R.string.pw_fallback_summary, label) }
        val details = buildList {
            add(s(R.string.pw_item_label) to label)
            if (p.uri.isNotEmpty() && p.uri != label) add(s(R.string.pw_uri_label) to p.uri)
            if (p.howText.isNotEmpty()) add(s(R.string.card_note) to p.howText)
            if (p.reason.length > 42) add(s(R.string.card_full_reason) to p.reason)
        }
        item(key = "$prefix:pw_card") {
            CompactApprovalCard(
                cardKey = "$prefix:pw",
                badge = if (pending) s(R.string.pw_badge_pending) else s(R.string.pw_badge_done, p.status.ifEmpty { s(R.string.card_handled) }),
                pending = pending,
                summary = summary,
                hint = if (pending) s(R.string.card_approve_on_phone) else "",
                details = details,
                detailToggleLabel = if (p.command.isNotEmpty()) s(R.string.card_detail_toggle_cmd) else s(R.string.card_detail_toggle),
                command = p.command,
                primaryLabel = null,
                secondaryLabel = if (pending && p.request.isNotEmpty() && workspace.isNotEmpty()) s(R.string.card_deny_request) else null,
                secondaryDestructive = true,
                busy = busy != null,
                onPrimary = {},
                onSecondary = {
                    onAct(
                        s(R.string.act_pw_deny),
                        "password.deny",
                        JSONObject().put("workspace", workspace).put("request", p.request),
                    )
                },
            )
        }
        return
    }

    card.signInAsk?.let { si ->
        val pending = si.status.isEmpty()
        val site = si.site.ifEmpty { s(R.string.signin_fallback_site) }
        val summary = si.reason.ifEmpty { s(R.string.signin_fallback_summary, site) }
        val details = buildList {
            if (si.site.isNotEmpty()) add(s(R.string.signin_site_label) to si.site)
            if (si.reason.length > 42) add(s(R.string.card_full_reason) to si.reason)
        }
        item(key = "$prefix:si_card") {
            CompactApprovalCard(
                cardKey = "$prefix:si",
                badge = if (pending) s(R.string.signin_badge_pending) else s(R.string.signin_badge_done, si.status),
                pending = pending,
                summary = summary,
                hint = if (pending) s(R.string.card_signin_on_phone) else "",
                details = details,
                detailToggleLabel = s(R.string.card_detail_toggle),
                command = "",
                primaryLabel = null,
                secondaryLabel = if (pending && si.id.isNotEmpty()) s(R.string.card_deny_request) else null,
                secondaryDestructive = true,
                busy = busy != null,
                onPrimary = {},
                onSecondary = {
                    onAct(
                        s(R.string.act_signin_deny),
                        "signin.deny",
                        JSONObject().put("station", station).put("id", si.id),
                    )
                },
            )
        }
        return
    }

    if (card.loginId.isNotEmpty()) {
        item(key = "$prefix:login_card") {
            CompactApprovalCard(
                cardKey = "$prefix:login",
                badge = s(R.string.cli_login_badge),
                pending = true,
                summary = s(R.string.cli_login_summary),
                hint = s(R.string.cli_login_hint),
                details = emptyList(),
                detailToggleLabel = "",
                command = "",
                primaryLabel = null,
                secondaryLabel = if (allowDismiss && effectiveThread > 0L) s(R.string.decision_dismiss) else null,
                busy = busy != null,
                onPrimary = {},
                onSecondary = {
                    onAct(
                        s(R.string.act_dismiss_card),
                        "decision.dismiss",
                        JSONObject().put("station", station).put("thread", effectiveThread).put("seq", card.seq),
                    )
                },
            )
        }
    }
}

@Composable
private fun CompactApprovalCard(
    cardKey: String,
    badge: String,
    pending: Boolean,
    summary: String,
    hint: String,
    details: List<Pair<String, String>>,
    detailToggleLabel: String,
    command: String,
    primaryLabel: String?,
    secondaryLabel: String?,
    secondaryDestructive: Boolean = false,
    busy: Boolean,
    onPrimary: () -> Unit,
    onSecondary: () -> Unit,
) {
    var expanded by remember(cardKey) { mutableStateOf(false) }
    val hasDetails = details.isNotEmpty() || command.isNotEmpty()
    val cardBg = if (pending) PendingBg else CardBg
    val borderColor = if (pending) Amber.copy(alpha = 0.52f) else CardBorder

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 2.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(cardBg)
            .border(1.dp, borderColor, RoundedCornerShape(14.dp))
            .padding(horizontal = 11.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            badge,
            fontSize = 10.sp,
            color = if (pending) Amber else Faint,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            summary,
            fontSize = 12.sp,
            lineHeight = 15.5.sp,
            color = Color.White,
            fontWeight = FontWeight.Medium,
            maxLines = if (expanded) 12 else 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (hint.isNotEmpty()) {
            Text(
                hint,
                fontSize = 9.5.sp,
                color = Faint,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (hasDetails && detailToggleLabel.isNotEmpty()) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(Color(0xFF232732))
                    .border(1.dp, Color(0xFF333947), RoundedCornerShape(999.dp))
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 9.dp, vertical = 3.dp),
            ) {
                Text(
                    if (expanded) s(R.string.card_detail_hide) else "$detailToggleLabel ▾",
                    fontSize = 10.sp,
                    color = Color(0xFFB5BDCB),
                    maxLines = 1,
                )
            }
        }
        if (expanded && hasDetails) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0xFF101217))
                    .border(1.dp, Color(0xFF252A36), RoundedCornerShape(12.dp))
                    .padding(horizontal = 9.dp, vertical = 7.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                for ((k, v) in details) {
                    Text(
                        s(R.string.card_kv_fmt, k, v),
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        color = Color(0xFFD5DAE2),
                    )
                }
                if (command.isNotEmpty()) {
                    Text(
                        command,
                        fontSize = 10.5.sp,
                        lineHeight = 14.sp,
                        fontFamily = FontFamily.Monospace,
                        color = Color(0xFFE6EDF3),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(CodeBg)
                            .padding(horizontal = 7.dp, vertical = 5.dp),
                    )
                }
            }
        }
        if (primaryLabel != null || secondaryLabel != null) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth().padding(top = 1.dp),
            ) {
                if (secondaryLabel != null) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(31.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .background(if (secondaryDestructive) Color(0xFF2B1C1B) else Color(0xFF242833))
                            .border(
                                1.dp,
                                if (secondaryDestructive) Red.copy(alpha = 0.55f) else Color(0xFF343A48),
                                RoundedCornerShape(16.dp),
                            )
                            .clickable(enabled = !busy, onClick = onSecondary),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            secondaryLabel,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (secondaryDestructive) Red else Color(0xFFD5DAE2),
                            maxLines = 1,
                        )
                    }
                }
                if (primaryLabel != null) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(31.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .background(Orange)
                            .clickable(enabled = !busy, onClick = onPrimary),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            primaryLabel,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

private fun formatDuration(seconds: Long, kind: String): String {
    if (seconds <= 0L) return ""
    val base = when {
        seconds >= 86400L -> s(R.string.dur_days, seconds / 86400L)
        seconds >= 3600L -> s(R.string.dur_hours, seconds / 3600L)
        else -> s(R.string.dur_mins, (seconds / 60L).coerceAtLeast(1L))
    }
    return if (kind == "fixed") s(R.string.dur_fixed, base) else s(R.string.dur_idle, base)
}
