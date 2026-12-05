package fail.still.watch

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.speech.RecognizerIntent
import android.util.Log
import androidx.annotation.StringRes
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.basicMarquee
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import androidx.wear.compose.foundation.rememberSwipeToDismissBoxState
import androidx.wear.compose.foundation.lazy.AutoCenteringParams
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.ScalingLazyColumnDefaults
import androidx.wear.compose.foundation.lazy.ScalingLazyListAnchorType
import androidx.wear.compose.foundation.lazy.ScalingLazyListScope
import androidx.wear.compose.foundation.lazy.ScalingLazyListState
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.ListHeader
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.SwipeToDismissBox
import androidx.wear.compose.material.Text
import androidx.wear.compose.material.TimeText
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

internal val Orange = Color(0xFFE5704A)
internal val Amber = Color(0xFFF2B84B)
internal val Blue = Color(0xFF60A5FA)
internal val Red = Color(0xFFE8685A)
internal val Bubble = Color(0xFF202124)
internal val CardBg = Color(0xFF16181E)
internal val CardBorder = Color(0xFF232732)
internal val PendingBg = Color(0xFF1D1915)
internal val Mine = Color(0xFF3A2A22)
internal val Line = Color(0xFF3C4043)
internal val Faint = Color(0xFF9AA0A6)

internal enum class StatusFilter(@StringRes val labelRes: Int) {
    ALL(R.string.filter_all),
    NEED(R.string.filter_pending),
    BUSY(R.string.filter_running),
    WATCHING(R.string.filter_watching),
    ARCHIVED(R.string.filter_archived);

    val label: String get() = s(labelRes)
}

private sealed interface Screen {
    data object List : Screen
    data object Workspaces : Screen
    data object Settings : Screen
    data object Language : Screen
    data object NewChat : Screen
    data class PickStation(val back: Screen = Screen.NewChat) : Screen
    data object Filter : Screen
    data class Status(val back: Screen = Screen.Settings) : Screen
    data class PickModel(val station: String, val of: String, @StringRes val titleRes: Int, val back: Screen) : Screen
    data class Open(val chat: Chat) : Screen
    data class History(val chat: Chat, val agentKey: String) : Screen
    data class Write(val chat: Chat, val replySeq: Long = 0L, val placeholder: String = "") : Screen
}

/** A topic followed while the composable that asks for it is shown: its value and error. */
@Composable
internal fun followState(topic: JSONObject?): Pair<Any?, String?> {
    val key = topic?.toString()
    val sub = remember(key) { topic?.let { Core.subscribe(it) } }
    DisposableEffect(key) { onDispose { sub?.close() } }
    return (sub?.value?.collectAsState()?.value) to (sub?.error?.collectAsState()?.value)
}

@Composable
internal fun follow(topic: JSONObject?): Any? = followState(topic).first

class MainActivity : ComponentActivity() {
    @Volatile private var activityVisible = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        L10n.refreshSystemLocale(this)
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        Core.startAsync(this) { Notify.follow(this) }
        Notify.schedule(this)
        setContent {
            MaterialTheme {
                val coreReady by Core.ready.collectAsState()
                val bootError by Core.bootError.collectAsState()
                var splashVisible by remember { mutableStateOf(!BootSplashState.played) }
                var splashKey by remember { mutableStateOf(0) }
                var sawLoggedOut by remember { mutableStateOf(false) }
                var loginReady by remember { mutableStateOf(false) }
                var signedReady by remember { mutableStateOf(false) }
                var signedCanSkip by remember { mutableStateOf(false) }
                var signedHint by remember { mutableStateOf("") }

                val accounts = if (coreReady) {
                    follow(JSONObject().put("topic", "accounts")) as? JSONArray
                } else {
                    null
                }
                val accountCount = accounts?.length()

                LaunchedEffect(accountCount) {
                    when {
                        accountCount == 0 -> {
                            sawLoggedOut = true
                        }
                        accountCount != null && accountCount > 0 && sawLoggedOut -> {
                            // Fresh sign-in: play the brand loading splash while workspaces + initial chat list load
                            sawLoggedOut = false
                            signedReady = false
                            signedCanSkip = false
                            signedHint = ""
                            splashKey += 1
                            splashVisible = true
                        }
                    }
                }

                LaunchedEffect(coreReady) {
                    if (coreReady && activityVisible) {
                        Core.fire("client.wake", JSONObject().put("away", 60_000).put("network", true).put("retry", false))
                        Core.fire("client.focus", JSONObject().put("visible", true).put("focused", true))
                    }
                }

                val bootReady = when {
                    !coreReady || accountCount == null -> false
                    accountCount == 0 -> loginReady
                    else -> signedReady
                }
                val bootCanSkip = when {
                    !coreReady || accountCount == null -> false
                    accountCount == 0 -> true
                    else -> signedCanSkip
                }
                val statusHint = when {
                    !coreReady -> s(R.string.boot_starting_core)
                    accountCount == null -> s(R.string.boot_reading_accounts)
                    accountCount == 0 -> s(R.string.boot_preparing_login)
                    else -> signedHint.ifEmpty { s(R.string.boot_reading_workspaces) }
                }

                Box(Modifier.fillMaxSize().background(Color.Black)) {
                    when {
                        !coreReady || accounts == null -> {
                            if (!splashVisible) Page { item { CircularProgressIndicator() } }
                        }
                        accounts.length() == 0 -> LoginScreen(onReady = { loginReady = it })
                        else -> Signed(
                            sub = accounts.getJSONObject(0).optString("sub"),
                            splashActive = splashVisible,
                            onBootState = { ready, canSkip, hint ->
                                signedReady = ready
                                signedCanSkip = canSkip
                                signedHint = hint
                            },
                        )
                    }

                    if (splashVisible) {
                        key(splashKey) {
                            BrandBootSplash(
                                ready = bootReady,
                                canSkip = bootCanSkip,
                                statusHint = statusHint,
                                bootError = bootError,
                                onRetry = { Core.startAsync(this@MainActivity) { Notify.follow(this@MainActivity) } },
                                onFinished = { splashVisible = false },
                            )
                        }
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        activityVisible = true
        if (L10n.refreshSystemLocale(this)) {
            Core.sendDeviceInfo()
        }
        // back in view: its links looked at again (the core's wake: a watch's network sleeps with it)
        Core.fire("client.wake", JSONObject().put("away", 60_000).put("network", true).put("retry", false))
        Core.fire("client.focus", JSONObject().put("visible", true).put("focused", true))
        Updates.onResume(this)
    }

    override fun onPause() {
        activityVisible = false
        super.onPause()
        Core.fire("client.focus", JSONObject().put("visible", false).put("focused", false))
    }
}

private fun chatsRowCount(value: JSONObject?): Int {
    val days = value?.optJSONArray("days") ?: return 0
    var count = 0
    for (i in 0 until days.length()) {
        count += days.optJSONObject(i)?.optJSONArray("items")?.length() ?: 0
    }
    return count
}

@Composable
private fun Signed(
    sub: String,
    splashActive: Boolean = false,
    onBootState: (ready: Boolean, canSkip: Boolean, hint: String) -> Unit = { _, _, _ -> },
) {
    var screen by remember { mutableStateOf<Screen>(Screen.List) }
    var selectedWsId by remember { mutableStateOf("") }
    val workspaces = follow(JSONObject().put("topic", "workspaces")) as? JSONArray
    val mine = (0 until (workspaces?.length() ?: 0)).map { workspaces!!.getJSONObject(it) }.firstOrNull { it.optJSONObject("account")?.optString("sub") == sub }
    val wsArray = mine?.optJSONArray("workspaces")
    val wsList = (0 until (wsArray?.length() ?: 0)).mapNotNull { i ->
        val obj = wsArray!!.optJSONObject(i) ?: return@mapNotNull null
        val id = obj.optString("id")
        if (id.isEmpty()) null else id to obj.optString("name").ifEmpty { id }
    }
    val wsCount = wsList.size
    val currentWs = wsList.firstOrNull { it.first == selectedWsId } ?: wsList.firstOrNull()
    val langTag = L10n.langTag
    val wsLoaded = mine != null && mine.optBoolean("loaded")
    val hasWs = currentWs != null
    LaunchedEffect(hasWs, wsLoaded, langTag) {
        if (!hasWs) {
            onBootState(wsLoaded, wsLoaded, if (wsLoaded) s(R.string.boot_no_workspace) else s(R.string.boot_reading_workspaces))
        }
    }
    if (currentWs == null) {
        if (!splashActive) {
            Page { item { CircularProgressIndicator() }; item { Note(if (wsLoaded) s(R.string.boot_no_workspace) else s(R.string.boot_reading_workspaces)) } }
        }
        return
    }
    val (workspaceId, workspaceName) = currentWs
    val newChatState = followState(JSONObject().put("topic", "newChat").put("scope", workspaceId))
    key(workspaceId) {
        var limit by remember { mutableStateOf(30) }
        var statusFilter by remember { mutableStateOf(StatusFilter.ALL) }
        // null = all projects, "" = unclassified, non-empty = specific project name
        var projectFilter by remember { mutableStateOf<String?>(null) }
        val chatsTopic = remember(workspaceId, statusFilter, projectFilter, limit) {
            if (statusFilter == StatusFilter.ARCHIVED) {
                JSONObject().put("topic", "archive").put("scope", workspaceId).put("limit", limit)
            } else {
                JSONObject().put("topic", "chats").put("scope", workspaceId).put("mine", false).apply {
                    if (statusFilter == StatusFilter.WATCHING) put("watching", true)
                    when (val pf = projectFilter) {
                        null -> {}
                        "" -> put("unclassified", true)
                        else -> put("project", pf)
                    }
                }
            }
        }
        val chatsState = followState(chatsTopic)
        val chatsObj = chatsState.first as? JSONObject
        val chatsErr = chatsState.second
        val chatsLoading = chatsObj == null || chatsObj.optBoolean("loading", false)
        val hasChatRows = chatsRowCount(chatsObj) > 0
        val chatsReady = chatsErr != null || (chatsObj != null && (hasChatRows || !chatsLoading))
        val chatsHint = when {
            chatsObj == null -> s(R.string.boot_loading_chats)
            else -> chatsObj.optJSONObject("trouble")?.optString("text")?.takeIf { it.isNotEmpty() }
                ?: chatsObj.optString("syncing").takeIf { it.isNotEmpty() }
                ?: chatsObj.optString("note").takeIf { it.isNotEmpty() }
                ?: s(R.string.boot_loading_chats)
        }
        LaunchedEffect(workspaceId, chatsReady, chatsHint) {
            onBootState(chatsReady, true, chatsHint)
        }
        val listState = rememberScalingLazyListState(initialCenterItemIndex = 0, initialCenterItemScrollOffset = 0)
        val renderList: @Composable (Boolean) -> Unit = { active ->
            ListScreen(
                workspace = workspaceId,
                name = workspaceName,
                wsCount = wsCount,
                chatsState = chatsState,
                statusFilter = statusFilter,
                projectFilter = projectFilter,
                onOpenFilter = { screen = Screen.Filter },
                onResetFilter = {
                    statusFilter = StatusFilter.ALL
                    projectFilter = null
                    limit = 30
                },
                onOpenSettings = { screen = Screen.Settings },
                listState = listState,
                limit = limit,
                onLimit = { limit = it },
                active = active,
                onOpenWorkspaces = { screen = Screen.Workspaces },
                onNewChat = { screen = Screen.NewChat },
                onOpen = { screen = Screen.Open(it) },
            )
        }
        when (val s = screen) {
            Screen.List -> renderList(true)
            Screen.Workspaces -> key("workspaces:$workspaceId") {
                BackHandler { screen = Screen.List }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "list:$workspaceId",
                    contentKey = "workspaces:$workspaceId",
                    onDismissed = { screen = Screen.List },
                ) { isBackground ->
                    if (isBackground) renderList(false)
                    else WorkspacePickScreen(
                        workspaces = wsList,
                        currentId = workspaceId,
                        onSelect = { id ->
                            selectedWsId = id
                            screen = Screen.List
                        },
                        onDone = { screen = Screen.List },
                    )
                }
            }
            Screen.Settings -> key("settings:$workspaceId") {
                BackHandler { screen = Screen.List }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "list:$workspaceId",
                    contentKey = "settings:$workspaceId",
                    onDismissed = { screen = Screen.List },
                ) { isBackground ->
                    if (isBackground) renderList(false)
                    else SettingsScreen(
                        sub = sub,
                        newChatInfo = newChatOf(newChatState.first),
                        onOpenStatus = { screen = Screen.Status(Screen.Settings) },
                        onOpenLanguage = { screen = Screen.Language },
                        onPickModel = { stationAddr ->
                            screen = Screen.PickModel(stationAddr, "new", R.string.title_default_model, Screen.Settings)
                        },
                        onPickStation = { screen = Screen.PickStation(Screen.Settings) },
                        onDone = { screen = Screen.List },
                    )
                }
            }
            Screen.Language -> key("language:$workspaceId") {
                BackHandler { screen = Screen.Settings }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "settings:$workspaceId",
                    contentKey = "language:$workspaceId",
                    onDismissed = { screen = Screen.Settings },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else LanguagePickScreen(onDone = { screen = Screen.Settings })
                }
            }
            Screen.Filter -> key("filter:$workspaceId") {
                BackHandler { screen = Screen.List }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "list:$workspaceId",
                    contentKey = "filter:$workspaceId",
                    onDismissed = { screen = Screen.List },
                ) { isBackground ->
                    if (isBackground) renderList(false)
                    else FilterMenuScreen(
                        workspace = workspaceId,
                        statusFilter = statusFilter,
                        projectFilter = projectFilter,
                        onSelectStatus = { f ->
                            statusFilter = f
                            if (f == StatusFilter.ARCHIVED) projectFilter = null
                            limit = 30
                            screen = Screen.List
                        },
                        onSelectProject = { selected ->
                            projectFilter = selected
                            if (statusFilter == StatusFilter.ARCHIVED) statusFilter = StatusFilter.ALL
                            limit = 30
                            screen = Screen.List
                        },
                        onReset = {
                            statusFilter = StatusFilter.ALL
                            projectFilter = null
                            limit = 30
                            screen = Screen.List
                        },
                        onDone = { screen = Screen.List },
                    )
                }
            }
            is Screen.Status -> key("status:$workspaceId:${s.back}") {
                BackHandler { screen = s.back }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "back:${s.back}",
                    contentKey = "status:$workspaceId",
                    onDismissed = { screen = s.back },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else StatusScreen(
                        workspace = workspaceId,
                        onDone = { screen = s.back },
                    )
                }
            }
            Screen.NewChat -> key("newChat:$workspaceId") {
                BackHandler { screen = Screen.List }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "list:$workspaceId",
                    contentKey = "newChat:$workspaceId",
                    onDismissed = { screen = Screen.List },
                ) { isBackground ->
                    if (isBackground) renderList(false)
                    else NewChatScreen(
                        newChatState = newChatState,
                        onPickStation = { screen = Screen.PickStation(Screen.NewChat) },
                        onPickModel = { stationAddr ->
                            screen = Screen.PickModel(stationAddr, "new", R.string.title_pick_model, Screen.NewChat)
                        },
                        onCreated = { created -> screen = Screen.Open(created) },
                        onCancel = { screen = Screen.List },
                    )
                }
            }
            is Screen.PickStation -> key("pickStation:$workspaceId:${s.back}") {
                BackHandler { screen = s.back }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "back:${s.back}",
                    contentKey = "pickStation:$workspaceId",
                    onDismissed = { screen = s.back },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else StationPickScreen(
                        workspace = workspaceId,
                        newChatState = newChatState,
                        onDone = { screen = s.back },
                    )
                }
            }
            is Screen.PickModel -> key("pickModel:${s.station}:${s.of}") {
                BackHandler { screen = s.back }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "back:${s.back}",
                    contentKey = "pickModel:${s.station}:${s.of}",
                    onDismissed = { screen = s.back },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else ModelPickScreen(
                        station = s.station,
                        of = s.of,
                        title = s(s.titleRes),
                        onDone = { screen = s.back },
                    )
                }
            }
            is Screen.Open -> key(s.chat.key) {
                var viewingImage by remember { mutableStateOf<Pair<String, Attachment>?>(null) }
                BackHandler {
                    if (viewingImage != null) viewingImage = null else screen = Screen.List
                }
                Box(Modifier.fillMaxSize()) {
                    SwipeToDismissBox(
                        state = rememberSwipeToDismissBoxState(),
                        backgroundKey = "list:$workspaceId",
                        contentKey = "open:${s.chat.key}",
                        hasBackground = viewingImage == null,
                        onDismissed = { screen = Screen.List },
                    ) { isBackground ->
                        if (isBackground) renderList(false)
                        else ChatScreen(
                            workspace = workspaceId,
                            chat = s.chat,
                            onWrite = { updated -> screen = Screen.Write(updated) },
                            onReplyCard = { updated, seq, placeholder ->
                                screen = Screen.Write(updated, replySeq = seq, placeholder = placeholder)
                            },
                            onPickModel = { updated, agentKey ->
                                screen = Screen.PickModel(updated.station, "session:$agentKey", R.string.title_change_model, Screen.Open(updated))
                            },
                            onOpenHistory = { updated, agentKey ->
                                screen = Screen.History(updated, agentKey)
                            },
                            onOpenImage = { sessionKey, att -> viewingImage = sessionKey to att },
                            onDone = { screen = Screen.List },
                        )
                    }
                    viewingImage?.let { (sessionKey, att) ->
                        ImageViewerOverlay(
                            station = s.chat.station,
                            sessionKey = sessionKey,
                            attachment = att,
                            onClose = { viewingImage = null },
                        )
                    }
                }
            }
            is Screen.History -> key("history:${s.chat.station}:${s.agentKey}") {
                BackHandler { screen = Screen.Open(s.chat) }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "open:${s.chat.key}",
                    contentKey = "history:${s.agentKey}",
                    onDismissed = { screen = Screen.Open(s.chat) },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else HistoryScreen(
                        station = s.chat.station,
                        agentKey = s.agentKey,
                        chatTitle = s.chat.title,
                        onDone = { screen = Screen.Open(s.chat) },
                    )
                }
            }
            is Screen.Write -> key("write:${s.chat.key}:${s.replySeq}") {
                BackHandler { screen = Screen.Open(s.chat) }
                SwipeToDismissBox(
                    state = rememberSwipeToDismissBoxState(),
                    backgroundKey = "open:${s.chat.key}",
                    contentKey = "write:${s.chat.key}:${s.replySeq}",
                    onDismissed = { screen = Screen.Open(s.chat) },
                ) { isBackground ->
                    if (isBackground) Box(Modifier.fillMaxSize().background(Color.Black))
                    else WriteScreen(s.chat, replySeq = s.replySeq, placeholder = s.placeholder, onDone = { screen = Screen.Open(s.chat) })
                }
            }
        }
    }
}

@Composable
internal fun Page(
    state: ScalingLazyListState = rememberScalingLazyListState(),
    topAligned: Boolean = false,
    content: ScalingLazyListScope.() -> Unit,
) {
    Scaffold(
        modifier = Modifier.background(Color.Black),
        timeText = { TimeText() },
        positionIndicator = { PositionIndicator(scalingLazyListState = state) },
    ) {
        if (topAligned) {
            ScalingLazyColumn(
                modifier = Modifier.fillMaxSize(),
                state = state,
                contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 19.dp, bottom = 44.dp),
                autoCentering = null,
                anchorType = ScalingLazyListAnchorType.ItemStart,
                scalingParams = ScalingLazyColumnDefaults.scalingParams(
                    edgeScale = 0.90f,
                    edgeAlpha = 0.78f,
                    minTransitionArea = 0.16f,
                    maxTransitionArea = 0.24f,
                ),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
                content = content,
            )
        } else {
            ScalingLazyColumn(
                modifier = Modifier.fillMaxSize(),
                state = state,
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                content = content,
            )
        }
    }
}

@Composable
internal fun Note(text: String, color: Color = Color.LightGray) {
    Text(text, color = color, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp))
}

// --- sign-in: the core's device login (auth.device.*), a QR scanned with a phone signed in to still.fail ---

@Composable
private fun LoginScreen(onReady: (Boolean) -> Unit = {}) {
    var qr by remember { mutableStateOf<Bitmap?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableStateOf(0) }
    val loginVisualReady = qr != null || error != null
    LaunchedEffect(loginVisualReady) { onReady(loginVisualReady) }
    LaunchedEffect(attempt) {
        error = null
        qr = null
        try {
            if (attempt == 0) {
                // a login started before the app was closed may already be confirmed on the phone
                val existing = runCatching { Core.call("auth.device.poll") as? JSONObject }.getOrNull()
                if (existing?.has("account") == true) return@LaunchedEffect
            }
            val deviceModel = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
            val begun = Core.call("auth.device.begin", JSONObject().put("device_name", s(R.string.device_name_fmt, deviceModel))) as JSONObject
            qr = qrOf(begun.getString("uri"), 320)
            // for a run on an emulator: `adb shell setprop log.tag.sfwatch DEBUG` says the address
            if (android.util.Log.isLoggable("sfwatch", android.util.Log.DEBUG)) android.util.Log.d("sfwatch", "login: ${begun.getString("uri")}")
            val interval = begun.optLong("interval", 3).coerceAtLeast(3) * 1000
            val until = begun.optLong("expires_at") * 1000
            while (until == 0L || System.currentTimeMillis() < until) {
                delay(interval)
                val polled = Core.call("auth.device.poll") as? JSONObject
                // signed in: the accounts topic takes the page from here
                if (polled?.has("account") == true) return@LaunchedEffect
            }
            error = s(R.string.login_qr_expired)
        } catch (e: Exception) {
            error = e.message ?: s(R.string.login_failed)
        }
    }
    Page {
        item { ListHeader { Text("still.fail") } }
        item {
            val bitmap = qr
            if (bitmap != null) {
                Image(bitmap.asImageBitmap(), contentDescription = s(R.string.login_qr_desc), modifier = Modifier.size(150.dp).background(Color.White, RoundedCornerShape(8.dp)).padding(6.dp))
            } else if (error == null) {
                CircularProgressIndicator()
            }
        }
        item { Note(error ?: s(R.string.login_scan_hint), if (error != null) Amber else Color.LightGray) }
        if (error != null) item { Chip(onClick = { attempt++ }, label = { Text(s(R.string.login_regenerate)) }, colors = ChipDefaults.primaryChipColors(backgroundColor = Orange)) }
    }
}

private fun qrOf(text: String, size: Int): Bitmap {
    val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size, mapOf(EncodeHintType.MARGIN to 0))
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.RGB_565)
    for (x in 0 until size) for (y in 0 until size) bitmap.setPixel(x, y, if (m[x, y]) android.graphics.Color.BLACK else android.graphics.Color.WHITE)
    return bitmap
}

// --- the chats: the core's sidebar for the workspace, waiting on you first ---

@Composable
private fun ListScreen(
    workspace: String,
    name: String,
    wsCount: Int,
    chatsState: Pair<Any?, String?>,
    statusFilter: StatusFilter,
    projectFilter: String?,
    onOpenFilter: () -> Unit,
    onResetFilter: () -> Unit,
    onOpenSettings: () -> Unit,
    listState: ScalingLazyListState,
    limit: Int,
    onLimit: (Int) -> Unit,
    active: Boolean,
    onOpenWorkspaces: () -> Unit,
    onNewChat: () -> Unit,
    onOpen: (Chat) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val updateState by Updates.state.collectAsState()
    val hasUpdateBadge = updateState is UpdateState.Available ||
        updateState is UpdateState.Ready ||
        updateState is UpdateState.NeedPermission ||
        updateState is UpdateState.Downloading
    val (value, topicErr) = chatsState
    val isArchivedView = statusFilter == StatusFilter.ARCHIVED
    val archiveData = if (isArchivedView) archiveOf(value) else null
    val all = if (isArchivedView) archiveData?.items.orEmpty() else chatsOf(value)
    val filtered = when (statusFilter) {
        StatusFilter.ALL, StatusFilter.WATCHING, StatusFilter.ARCHIVED -> all
        StatusFilter.NEED -> all.filter { it.waiting || it.tone == "alert" }
        StatusFilter.BUSY -> all.filter { it.working }
    }
    val sorted = if (isArchivedView) {
        filtered
    } else {
        filtered.sortedWith(
            compareByDescending<Chat> { it.pinned }
                .thenByDescending { it.waiting }
                .thenByDescending { it.tone == "alert" }
                .thenByDescending { it.working }
                .thenByDescending { it.unread },
        )
    }
    val chats = if (isArchivedView) sorted else sorted.take(limit)
    val moreInCore = if (isArchivedView) 0L else ((value as? JSONObject)?.optLong("more", 0L) ?: 0L)
    val hasMoreChats = if (isArchivedView) (archiveData?.more == true) else (sorted.size > limit || moreInCore > 0L)
    val isScrolling = listState.isScrollInProgress
    var revealedKey by remember { mutableStateOf<String?>(null) }
    var confirmSwipeChat by remember { mutableStateOf<Chat?>(null) }
    var archivingKey by remember { mutableStateOf<String?>(null) }
    var swipeErr by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(isScrolling) {
        if (isScrolling && revealedKey != null) revealedKey = null
    }
    LaunchedEffect(statusFilter, projectFilter, workspace) {
        revealedKey = null
        confirmSwipeChat = null
        swipeErr = null
    }
    fun performArchive(target: Chat, archived: Boolean) {
        if (archivingKey != null) return
        archivingKey = target.key
        swipeErr = null
        revealedKey = null
        confirmSwipeChat = null
        scope.launch {
            try {
                val p = JSONObject()
                    .put("station", target.station)
                    .put("archived", archived)
                if (target.thread > 0L) p.put("thread", target.thread)
                if (target.session.isNotEmpty()) p.put("session", target.session)
                Core.call("chat.archive", p)
            } catch (e: Exception) {
                swipeErr = e.message ?: if (archived) s(R.string.swipe_archive_failed) else s(R.string.swipe_restore_failed)
            } finally {
                archivingKey = null
            }
        }
    }
    fun requestSwipeAction(target: Chat) {
        if (archivingKey != null) return
        if (!target.archived && target.swipeAsk.isNotEmpty()) {
            revealedKey = null
            confirmSwipeChat = target
        } else {
            performArchive(target, archived = !target.archived)
        }
    }
    val hasFilter = statusFilter != StatusFilter.ALL || projectFilter != null
    val langTag = L10n.langTag
    val activeFilterLabel = remember(statusFilter, projectFilter, langTag) {
        buildList {
            if (statusFilter != StatusFilter.ALL) add(statusFilter.label)
            when (projectFilter) {
                null -> {}
                "" -> add(s(R.string.unclassified))
                else -> add(projectFilter)
            }
        }.joinToString(" · ")
    }
    if (active) {
        LaunchedEffect(workspace) { Core.fire("client.focus", JSONObject().put("visible", true).put("focused", true).put("chat", JSONObject.NULL).put("workspace", workspace)) }
    }
    fun ScalingLazyListScope.addChatRows(items: List<Chat>) {
        for (c in items) {
            item(key = c.key) {
                SwipeableChatRow(
                    c = c,
                    isScrolling = isScrolling,
                    isRevealed = revealedKey == c.key,
                    busy = archivingKey == c.key,
                    onReveal = { revealedKey = c.key },
                    onDismissReveal = { if (revealedKey == c.key) revealedKey = null },
                    onOpen = {
                        revealedKey = null
                        confirmSwipeChat = null
                        onOpen(c)
                    },
                    onSwipeAction = { requestSwipeAction(c) },
                )
            }
            if (confirmSwipeChat?.key == c.key) {
                item(key = "confirm:${c.key}") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 4.dp)
                            .background(Color(0xFF2A1C16), RoundedCornerShape(16.dp))
                            .border(1.dp, Amber, RoundedCornerShape(16.dp))
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(c.swipeAsk, color = Color.White, fontSize = 11.sp, textAlign = TextAlign.Center)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                            CompactChip(
                                onClick = { confirmSwipeChat = null },
                                label = { Text(s(R.string.cancel), maxLines = 1, fontSize = 11.sp) },
                                colors = ChipDefaults.secondaryChipColors(),
                                modifier = Modifier.weight(1f),
                            )
                            CompactChip(
                                onClick = { performArchive(c, archived = true) },
                                label = { Text(s(R.string.act_archive), maxLines = 1, fontSize = 11.sp) },
                                colors = ChipDefaults.primaryChipColors(backgroundColor = Color(0xFFC94A38)),
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }
    }
    Page(listState, topAligned = true) {
        item(key = "ws_header") {
            val title = name.ifEmpty { "still.fail" }
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .let { m -> if (wsCount > 1) m.clickable(onClick = onOpenWorkspaces) else m }
                    .padding(horizontal = 8.dp, vertical = 1.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    title,
                    color = Color.White,
                    fontSize = 11.5.sp,
                    lineHeight = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (wsCount > 1) {
                    Text("▾", color = Color(0xFF8B93A1), fontSize = 9.5.sp, lineHeight = 12.sp)
                }
            }
        }
        item(key = "new_and_filter_row") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 1.dp),
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .size(29.dp)
                        .clip(CircleShape)
                        .background(if (hasUpdateBadge) Color(0x2AE06B2E) else Color(0xFF17191F))
                        .border(1.dp, if (hasUpdateBadge) Orange else Color(0xFF2C303B), CircleShape)
                        .clickable(onClick = onOpenSettings),
                    contentAlignment = Alignment.Center,
                ) {
                    GearIcon(tint = if (hasUpdateBadge) Color(0xFFF48A52) else Color(0xFFD1D5DB))
                    if (hasUpdateBadge) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(top = 4.dp, end = 4.dp)
                                .size(5.dp)
                                .clip(CircleShape)
                                .background(Orange),
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(29.dp)
                        .clip(RoundedCornerShape(14.5.dp))
                        .background(Brush.verticalGradient(listOf(Color(0xFFDC6F3A), Color(0xFFC45828))))
                        .clickable(onClick = onNewChat),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        s(R.string.new_chat_btn),
                        color = Color.White,
                        fontSize = 11.sp,
                        lineHeight = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(29.dp)
                        .clip(CircleShape)
                        .background(if (hasFilter) Color(0x2AE06B2E) else Color(0xFF17191F))
                        .border(1.dp, if (hasFilter) Orange else Color(0xFF2C303B), CircleShape)
                        .clickable(onClick = onOpenFilter),
                    contentAlignment = Alignment.Center,
                ) {
                    Canvas(modifier = Modifier.size(12.dp)) {
                        val stroke = 1.6.dp.toPx()
                        val tint = if (hasFilter) Color(0xFFF48A52) else Color(0xFFD1D5DB)
                        val w = size.width
                        val h = size.height
                        drawLine(tint, Offset(w * 0.12f, h * 0.22f), Offset(w * 0.88f, h * 0.22f), stroke, StrokeCap.Round)
                        drawLine(tint, Offset(w * 0.25f, h * 0.50f), Offset(w * 0.75f, h * 0.50f), stroke, StrokeCap.Round)
                        drawLine(tint, Offset(w * 0.38f, h * 0.78f), Offset(w * 0.62f, h * 0.78f), stroke, StrokeCap.Round)
                    }
                    if (hasFilter) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(top = 4.dp, end = 4.dp)
                                .size(5.dp)
                                .clip(CircleShape)
                                .background(Orange),
                        )
                    }
                }
            }
        }
        if (hasFilter) {
            item(key = "active_filter_bar") {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0x24E06B2E))
                        .border(1.dp, Color(0x80E06B2E), RoundedCornerShape(999.dp))
                        .padding(start = 10.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        activeFilterLabel,
                        color = Color(0xFFF6A478),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .clickable(onClick = onOpenFilter)
                            .padding(vertical = 2.dp),
                    )
                    Box(
                        modifier = Modifier
                            .size(22.dp)
                            .clip(CircleShape)
                            .clickable(onClick = onResetFilter),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text("×", color = Color(0xFFF48A52), fontSize = 13.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
        val chatsLoading = !isArchivedView && !hasFilter && (value as? JSONObject)?.optBoolean("loading", false) == true
        if (topicErr != null) item { Note(topicErr, Amber) }
        else if (value == null) item { CircularProgressIndicator() }
        (value as? JSONObject)?.optJSONObject("trouble")?.optString("text")?.takeIf { it.isNotEmpty() }?.let { item { Note(it, Amber) } }
        archiveData?.note?.takeIf { it.isNotEmpty() }?.let { item(key = "archive_note") { Note(it, Amber) } }
        swipeErr?.let { item(key = "swipe_err") { Note(it, Amber) } }
        if (value != null && chats.isEmpty()) {
            if (chatsLoading) {
                item { CircularProgressIndicator() }
                item { Note(s(R.string.boot_loading_chats)) }
            } else {
                val emptyHint = if (isArchivedView) s(R.string.empty_archived) else if (hasFilter) s(R.string.empty_filtered) else s(R.string.empty_chats)
                item { Note(emptyHint) }
                if (hasFilter) {
                    item(key = "filter_empty_reset") {
                        CompactChip(
                            onClick = onResetFilter,
                            label = { Text(s(R.string.reset_filter), fontSize = 11.sp) },
                            colors = ChipDefaults.outlinedChipColors(contentColor = Faint),
                            border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                        )
                    }
                }
            }
        }
        if (!isArchivedView && statusFilter == StatusFilter.ALL) {
            val pinnedChats = chats.filter { it.pinned }
            val pendingChats = chats.filter { !it.pinned && (it.waiting || it.tone == "alert") }
            val recentChats = chats.filter { !it.pinned && !it.waiting && it.tone != "alert" }
            if (pinnedChats.isNotEmpty()) {
                item(key = "sec_pinned") { HomeSectionLabel(s(R.string.section_pinned), Faint) }
                addChatRows(pinnedChats)
            }
            if (pendingChats.isNotEmpty()) {
                item(key = "sec_pending") { HomeSectionLabel(s(R.string.section_pending), Amber) }
                addChatRows(pendingChats)
            }
            if (recentChats.isNotEmpty()) {
                item(key = "sec_recent") { HomeSectionLabel(s(R.string.section_recent), Faint) }
                addChatRows(recentChats)
            }
        } else {
            addChatRows(chats)
        }
        if (hasMoreChats) {
            item {
                CompactChip(
                    onClick = {
                        val next = limit + 30
                        onLimit(next)
                        if (!isArchivedView && next > all.size && moreInCore > 0L) {
                            scope.launch {
                                runCatching {
                                    val p = JSONObject().put("scope", workspace).put("mine", false).put("rows", next).apply {
                                        if (statusFilter == StatusFilter.WATCHING) put("watching", true)
                                        when (val pf = projectFilter) {
                                            null -> {}
                                            "" -> put("unclassified", true)
                                            else -> put("project", pf)
                                        }
                                    }
                                    Core.call("chats.window", p)
                                }.onFailure { Log.w("sfwatch", "chats.window: $it") }
                            }
                        }
                    },
                    label = { Text(s(R.string.load_more_chats), fontSize = 12.sp) },
                    colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                    border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                )
            }
        }
    }
}

@Composable
private fun HomeSectionLabel(text: String, color: Color) {
    Text(
        text = text,
        color = color,
        fontSize = 9.5.sp,
        lineHeight = 11.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 6.dp, end = 6.dp, top = 2.dp, bottom = 0.dp),
    )
}

@Composable
private fun GearIcon(tint: Color) {
    Canvas(modifier = Modifier.size(13.dp)) {
        val cx = size.width / 2f
        val cy = size.height / 2f
        val ringR = size.minDimension * 0.28f
        val innerR = size.minDimension * 0.36f
        val outerR = size.minDimension * 0.48f
        val strokeW = 1.6.dp.toPx()
        drawCircle(
            color = tint,
            radius = ringR,
            center = Offset(cx, cy),
            style = Stroke(width = strokeW),
        )
        for (i in 0 until 8) {
            val angle = i * (PI / 4.0)
            val dx = cos(angle).toFloat()
            val dy = sin(angle).toFloat()
            drawLine(
                color = tint,
                start = Offset(cx + dx * innerR, cy + dy * innerR),
                end = Offset(cx + dx * outerR, cy + dy * outerR),
                strokeWidth = strokeW,
                cap = StrokeCap.Round,
            )
        }
    }
}

private fun formatModelSummary(info: NewChatInfo?): String {
    if (info == null || info.waiting) return s(R.string.loading)
    return listOfNotNull(
        info.modelName.takeIf { it.isNotEmpty() },
        info.effort.takeIf { it.isNotEmpty() },
        if (info.showRuntime && info.runtime.isNotEmpty()) runtimeLabel(info.runtime) else null,
    ).joinToString(" · ").ifEmpty { s(R.string.default_model) }
}

@Composable
private fun SettingsScreen(
    sub: String,
    newChatInfo: NewChatInfo?,
    onOpenStatus: () -> Unit,
    onOpenLanguage: () -> Unit,
    onPickModel: (String) -> Unit,
    onPickStation: () -> Unit,
    onDone: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val updateState by Updates.state.collectAsState()
    val station = newChatInfo?.station
    val modelSubtitle = if (station != null) {
        "${station.name} · ${formatModelSummary(newChatInfo)}"
    } else if (newChatInfo == null) {
        s(R.string.loading)
    } else {
        s(R.string.no_online_station)
    }

    Page(state = rememberScalingLazyListState(initialCenterItemIndex = 0, initialCenterItemScrollOffset = 0), topAligned = true) {
        item(key = "settings_hdr") {
            Text(s(R.string.settings_title), color = Color(0xFFE5E7EB), fontSize = 11.5.sp, lineHeight = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(vertical = 1.dp))
        }
        item(key = "settings_status") {
            Box(Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                SettingsRowCard(
                    title = s(R.string.settings_status_title),
                    subtitle = s(R.string.settings_status_sub),
                    onClick = onOpenStatus,
                )
            }
        }
        if (Updates.isConfigured) {
            item(key = "settings_update") {
                UpdateActionButton(updateState, context)
            }
            if (updateState is UpdateState.NeedPermission && (updateState as UpdateState.NeedPermission).settingsUnavailable) {
                item(key = "settings_upd_perm_cmd") {
                    Note("adb shell appops set fail.still.watch REQUEST_INSTALL_PACKAGES allow", Amber)
                }
            }
        }
        item(key = "settings_model") {
            SettingsRowCard(
                title = s(R.string.settings_model_title),
                subtitle = modelSubtitle,
                enabled = newChatInfo != null && !newChatInfo.waiting && (station != null || newChatInfo.stations.isNotEmpty()),
                onClick = {
                    if (station != null && !newChatInfo.presetModel) onPickModel(station.station)
                    else onPickStation()
                },
            )
        }
        item(key = "settings_language") {
            SettingsRowCard(
                title = s(R.string.settings_language_title),
                subtitle = L10n.currentSummary(),
                onClick = onOpenLanguage,
            )
        }
        item(key = "settings_signout") {
            CompactChip(
                onClick = {
                    scope.launch {
                        runCatching { Core.call("auth.signOut", JSONObject().put("account", sub)) }
                            .onFailure { Log.w("sfwatch", "signOut: $it") }
                    }
                },
                label = { Text(s(R.string.settings_sign_out), fontSize = 11.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}

@Composable
private fun LanguagePickScreen(onDone: () -> Unit) {
    val context = LocalContext.current
    val current = L10n.mode
    Page {
        item { ListHeader { Text(s(R.string.settings_language_title), maxLines = 1) } }
        for (m in LangMode.entries) {
            val selected = m == current
            val sub = if (m == LangMode.AUTO) L10n.systemLanguageName() else ""
            item(key = "lang:${m.name}") {
                Chip(
                    onClick = {
                        L10n.setMode(context, m)
                        onDone()
                    },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(L10n.modeLabel(m), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    secondaryLabel = if (sub.isNotEmpty()) ({ Text(sub, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) }) else null,
                    colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                )
            }
        }
        item(key = "lang_back") {
            CompactChip(
                onClick = onDone,
                label = { Text(s(R.string.back), fontSize = 11.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}

@Composable
private fun SettingsRowCard(
    title: String,
    subtitle: String,
    subtitleColor: Color = Faint,
    borderColor: Color = CardBorder,
    bgColor: Color = CardBg,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(13.dp))
            .background(bgColor)
            .border(1.dp, borderColor, RoundedCornerShape(13.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.5.dp)) {
            Text(
                title,
                color = if (enabled) Color.White else Faint,
                fontSize = 11.5.sp,
                lineHeight = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle.isNotEmpty()) {
                Text(
                    subtitle,
                    color = subtitleColor,
                    fontSize = 9.5.sp,
                    lineHeight = 12.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Text("›", color = Color(0xFF6B7280), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun WorkspacePickScreen(
    workspaces: List<Pair<String, String>>,
    currentId: String,
    onSelect: (String) -> Unit,
    onDone: () -> Unit,
) {
    Page {
        item { ListHeader { Text(s(R.string.pick_workspace)) } }
        for ((id, wsName) in workspaces) {
            val selected = id == currentId
            item(key = "ws:$id") {
                Chip(
                    onClick = { onSelect(id) },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(wsName, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    secondaryLabel = if (selected) ({ Text(s(R.string.current_workspace), fontSize = 11.sp) }) else null,
                    colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                )
            }
        }
        item(key = "ws_back") {
            CompactChip(
                onClick = onDone,
                label = { Text(s(R.string.back), fontSize = 11.sp) },
                colors = ChipDefaults.childChipColors(contentColor = Faint),
            )
        }
    }
}

@Composable
private fun UpdateActionButton(state: UpdateState, context: android.content.Context) {
    when (state) {
        UpdateState.Idle, UpdateState.Checking, UpdateState.UpToDate -> {
            val checking = state is UpdateState.Checking
            SettingsRowCard(
                title = s(R.string.upd_check_title),
                subtitle = when (state) {
                    UpdateState.Checking -> s(R.string.upd_checking)
                    UpdateState.UpToDate -> s(R.string.upd_up_to_date, BuildConfig.VERSION_NAME)
                    else -> s(R.string.upd_current_ver, BuildConfig.VERSION_NAME)
                },
                enabled = !checking,
                onClick = { if (!checking) Updates.checkNow(context) },
            )
        }
        is UpdateState.Available -> SettingsRowCard(
            title = s(R.string.upd_available_title, state.release.versionName),
            subtitle = s(R.string.upd_available_sub, formatBytes(state.release.size)),
            subtitleColor = Color(0xFFF4976C),
            borderColor = Orange.copy(alpha = 0.6f),
            bgColor = Color(0xFF1E1917),
            onClick = { Updates.downloadNow(context) },
        )
        is UpdateState.Downloading -> SettingsRowCard(
            title = s(R.string.upd_downloading_title, state.release.versionName, state.percent),
            subtitle = s(R.string.upd_downloading_sub),
            subtitleColor = Color(0xFFF4976C),
            borderColor = Orange.copy(alpha = 0.45f),
            enabled = false,
            onClick = {},
        )
        is UpdateState.Ready -> {
            val sub = state.release.notes.lineSequence().firstOrNull { it.isNotBlank() }?.trim() ?: s(R.string.upd_ready_sub)
            SettingsRowCard(
                title = s(R.string.upd_ready_title, state.release.versionName),
                subtitle = sub,
                subtitleColor = Color(0xFF8BE2A2),
                borderColor = Green.copy(alpha = 0.7f),
                bgColor = Color(0xFF15241A),
                onClick = { Updates.install(context) },
            )
        }
        is UpdateState.NeedPermission -> SettingsRowCard(
            title = s(R.string.upd_need_perm_title),
            subtitle = if (state.settingsUnavailable) s(R.string.upd_need_perm_no_settings) else s(R.string.upd_need_perm_sub),
            subtitleColor = Amber,
            borderColor = Amber.copy(alpha = 0.7f),
            bgColor = PendingBg,
            onClick = { Updates.install(context) },
        )
        is UpdateState.Installing -> SettingsRowCard(
            title = s(R.string.upd_installing_title, state.release.versionName),
            subtitle = s(R.string.upd_installing_sub),
            onClick = { Updates.install(context) },
        )
        is UpdateState.Error -> SettingsRowCard(
            title = s(R.string.upd_error_title),
            subtitle = state.message,
            subtitleColor = Amber,
            borderColor = Amber.copy(alpha = 0.6f),
            onClick = {
                if (state.release != null) Updates.install(context)
                else Updates.checkNow(context)
            },
        )
    }
}

@Composable
private fun SwipeableChatRow(
    c: Chat,
    isScrolling: Boolean,
    isRevealed: Boolean,
    busy: Boolean,
    onReveal: () -> Unit,
    onDismissReveal: () -> Unit,
    onOpen: () -> Unit,
    onSwipeAction: () -> Unit,
) {
    val canSwipe = c.swipeArchive || c.archived
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val revealPx = with(density) { 74.dp.toPx() }
    val triggerPx = with(density) { 112.dp.toPx() }
    val maxDragPx = with(density) { 144.dp.toPx() }
    val offsetX = remember(c.key) { Animatable(0f) }

    LaunchedEffect(isRevealed) {
        if (!isRevealed && offsetX.value != 0f) offsetX.animateTo(0f)
    }

    Box(modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp))) {
        if (canSwipe && (offsetX.value < -1f || isRevealed)) {
            val willAutoTrigger = offsetX.value <= -triggerPx
            val bgColor = when {
                c.archived && willAutoTrigger -> Color(0xFF39874D)
                c.archived -> Color(0xFF2E6B3E)
                willAutoTrigger -> Color(0xFFE04C38)
                else -> Color(0xFFC94A38)
            }
            val actionText = when {
                busy -> s(R.string.working)
                c.archived && willAutoTrigger -> s(R.string.swipe_release_restore)
                c.archived -> s(R.string.swipe_restore)
                willAutoTrigger -> s(R.string.swipe_release_archive)
                else -> s(R.string.swipe_archive)
            }
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .background(bgColor)
                    .clickable(enabled = !busy) { onSwipeAction() }
                    .padding(end = 14.dp),
                contentAlignment = Alignment.CenterEnd,
            ) {
                Text(actionText, color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .offset { IntOffset(offsetX.value.roundToInt(), 0) }
                .pointerInput(c.key, canSwipe, busy) {
                    if (!canSwipe) return@pointerInput
                    detectHorizontalDragGestures(
                        onHorizontalDrag = { change, dragAmount ->
                            if (busy) return@detectHorizontalDragGestures
                            val next = (offsetX.value + dragAmount).coerceIn(-maxDragPx, 0f)
                            if (next != offsetX.value || offsetX.value < 0f) {
                                change.consume()
                                scope.launch { offsetX.snapTo(next) }
                            }
                        },
                        onDragEnd = {
                            if (busy) return@detectHorizontalDragGestures
                            scope.launch {
                                when {
                                    offsetX.value <= -triggerPx -> {
                                        offsetX.animateTo(0f)
                                        onSwipeAction()
                                    }
                                    offsetX.value <= -revealPx * 0.45f -> {
                                        onReveal()
                                        offsetX.animateTo(-revealPx)
                                    }
                                    else -> {
                                        onDismissReveal()
                                        offsetX.animateTo(0f)
                                    }
                                }
                            }
                        },
                        onDragCancel = {
                            scope.launch {
                                onDismissReveal()
                                offsetX.animateTo(0f)
                            }
                        },
                    )
                },
        ) {
            ChatChip(
                c = c,
                isScrolling = isScrolling || offsetX.value < -1f,
                onClick = {
                    if (isRevealed || offsetX.value < -4f) {
                        onDismissReveal()
                        scope.launch { offsetX.animateTo(0f) }
                    } else {
                        onOpen()
                    }
                },
            )
        }
    }
}

@Composable
private fun ChatChip(c: Chat, isScrolling: Boolean, onClick: () -> Unit) {
    val isUrgent = c.waiting || c.tone == "alert"
    val dot = when {
        c.tone == "alert" -> Red
        c.waiting -> Amber
        c.working -> Blue
        c.unread -> Orange
        else -> null
    }
    val subColor = when {
        c.tone == "alert" -> Red
        c.waiting -> Color(0xFFF0B45B)
        c.working -> Color(0xFF8AB8FA)
        else -> Color(0xFF8C93A0)
    }
    val subtitle = when {
        c.line.isNotEmpty() -> c.line.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
        c.working -> s(R.string.working)
        c.dayLabel.isNotEmpty() -> c.dayLabel
        else -> ""
    }
    val bgBrush = if (isUrgent) {
        Brush.verticalGradient(listOf(Color(0xFF1E1A16), Color(0xFF171514)))
    } else {
        Brush.verticalGradient(listOf(CardBg, CardBg))
    }
    val borderColor = if (c.tone == "alert") Red.copy(alpha = 0.45f) else if (c.waiting) Amber.copy(alpha = 0.42f) else CardBorder

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(13.dp))
            .background(bgBrush)
            .border(1.dp, borderColor, RoundedCornerShape(13.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(1.5.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            if (dot != null) {
                Box(
                    Modifier
                        .size(5.dp)
                        .clip(CircleShape)
                        .background(dot),
                )
            }
            val titleMod = Modifier
                .weight(1f)
                .padding(start = if (dot != null) 5.dp else 0.dp)
                .let { m ->
                    if (!isScrolling) {
                        m.basicMarquee(
                            iterations = Int.MAX_VALUE,
                            repeatDelayMillis = 2500,
                            initialDelayMillis = 1200,
                            velocity = 26.dp,
                        )
                    } else m
                }
            Text(
                c.title,
                color = if (c.settled && !isUrgent && !c.unread) Color(0xFFB6BCC7) else Color(0xFFF9FAFB),
                fontSize = 11.5.sp,
                lineHeight = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                softWrap = false,
                overflow = if (isScrolling) TextOverflow.Ellipsis else TextOverflow.Clip,
                modifier = titleMod,
            )
            if (c.pinned) {
                Text(
                    s(R.string.badge_pinned),
                    color = Color(0xFF8C93A0),
                    fontSize = 9.sp,
                    lineHeight = 11.sp,
                    modifier = Modifier.padding(start = 5.dp),
                )
            }
        }
        if (subtitle.isNotEmpty()) {
            Text(
                subtitle,
                color = subColor,
                fontSize = 9.5.sp,
                lineHeight = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = if (dot != null) 10.dp else 0.dp),
            )
        }
    }
}

// --- one chat: the core's `chat` topic, what its agent is doing (`agentCard`), its card, quick replies ---

@Composable
private fun ChatScreen(
    workspace: String,
    chat: Chat,
    onWrite: (Chat) -> Unit,
    onReplyCard: (Chat, Long, String) -> Unit,
    onPickModel: (Chat, String) -> Unit,
    onOpenHistory: (Chat, String) -> Unit,
    onOpenImage: (String, Attachment) -> Unit,
    onDone: () -> Unit,
) {
    val chatTopic = remember(chat.station, chat.thread, chat.session) {
        JSONObject().put("topic", "chat").put("station", chat.station).apply {
            if (chat.thread > 0L) put("thread", chat.thread) else put("session", chat.session)
        }
    }
    val (chatVal, chatErr) = followState(chatTopic)
    val opened = openedOf(chatVal)
    val effectiveThread = if (chat.thread > 0L) chat.thread else (opened?.threadId ?: 0L)
    val currentChat = remember(chat, effectiveThread, opened?.title) {
        chat.copy(
            thread = effectiveThread,
            title = opened?.title?.ifEmpty { null } ?: chat.title,
        )
    }
    val working = opened?.working
    val doing = doingOf(follow(working?.let { JSONObject().put("topic", "agentCard").put("station", chat.station).put("key", it.first) }))
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    var confirmArchive by remember(chat.key) { mutableStateOf(false) }
    var loadingOlder by remember(chat.key) { mutableStateOf(false) }
    var loadingNewer by remember(chat.key) { mutableStateOf(false) }
    var olderErr by remember(chat.key) { mutableStateOf<String?>(null) }
    var seenMaxSeq by remember(chat.key) { mutableStateOf<Long?>(null) }
    var scrollToEnd by remember(chat.key) { mutableStateOf(true) }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    val scope = rememberCoroutineScope()
    val list = rememberScalingLazyListState()
    val lastSeq = opened?.messages?.lastOrNull()?.seq
    val atEnd = opened?.newer != true
    val olderErrorText = olderErr ?: opened?.olderFailed?.takeIf { it.isNotEmpty() && opened.older == "failed" }
    // shown, its end in view: the core reads it as read, and keeps it current first
    LaunchedEffect(chat.key, effectiveThread, lastSeq, atEnd, scrollToEnd, opened?.messages?.size, opened?.outbox?.size) {
        if (effectiveThread > 0L) {
            val focus = JSONObject().put("station", chat.station).put("thread", effectiveThread).put("end", atEnd)
            if (atEnd && lastSeq != null) focus.put("seen", lastSeq)
            Core.fire("client.focus", JSONObject().put("visible", true).put("focused", true).put("chat", focus))
        }
        val totalItems = (opened?.messages?.size ?: 0) + (opened?.outbox?.size ?: 0)
        if (opened != null && totalItems > 0 && atEnd) {
            val shouldScroll = scrollToEnd || (lastSeq != null && seenMaxSeq != null && lastSeq > seenMaxSeq!!)
            if (shouldScroll) {
                val offset = 1 + (if (opened.more) 1 else 0) + (if (olderErrorText != null) 1 else 0)
                list.scrollToItem(offset + totalItems - 1)
                scrollToEnd = false
            }
            if (lastSeq != null && (seenMaxSeq == null || lastSeq > seenMaxSeq!!)) seenMaxSeq = lastSeq
        }
    }
    DisposableEffect(chat.key, effectiveThread) {
        onDispose {
            if (effectiveThread > 0L) {
                Core.fire("client.focus", JSONObject().put("left", JSONObject().put("station", chat.station).put("thread", effectiveThread)))
            }
        }
    }
    LaunchedEffect(working != null) {
        while (working != null) {
            now = System.currentTimeMillis()
            delay(1_000)
        }
    }
    fun act(what: String, name: String, params: JSONObject, afterSuccess: (() -> Unit)? = null) {
        busy = what
        scope.launch {
            var ok = false
            error = try {
                Core.call(name, params)
                ok = true
                null
            } catch (e: Exception) {
                e.message
            }
            busy = null
            if (ok) afterSuccess?.invoke()
        }
    }
    fun sendTextParams(text: String): JSONObject = JSONObject().put("station", chat.station).put("text", text).apply {
        if (effectiveThread > 0L) put("thread", effectiveThread) else put("session", chat.session)
    }
    fun outboxActionParams(id: String): JSONObject = JSONObject().put("station", chat.station).put("id", id).apply {
        if (effectiveThread > 0L) put("thread", effectiveThread) else put("session", chat.session)
    }
    val agent = opened?.agent
    val fallbackKey = agent?.key.orEmpty().ifEmpty { chat.session }
    val modelSummary = remember(agent, chat.stationName) {
        listOfNotNull(
            agent?.model?.takeIf { it.isNotEmpty() } ?: agent?.runtime?.takeIf { it.isNotEmpty() }?.let { runtimeLabel(it) },
            agent?.effort?.takeIf { it.isNotEmpty() },
            chat.stationName.takeIf { it.isNotEmpty() },
        ).joinToString(" · ")
    }
    fun doArchive(targetArchived: Boolean) {
        confirmArchive = false
        val p = JSONObject().put("station", chat.station).put("archived", targetArchived).apply {
            if (effectiveThread > 0L) put("thread", effectiveThread)
            if (fallbackKey.isNotEmpty()) put("session", fallbackKey)
        }
        act(
            what = if (targetArchived) s(R.string.act_archive) else s(R.string.act_unarchive),
            name = "chat.archive",
            params = p,
            afterSuccess = { if (targetArchived) onDone() },
        )
    }
    Page(list) {
        item { ListHeader { Text(opened?.title?.ifEmpty { null } ?: chat.title, maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center) } }
        if (opened?.more == true && effectiveThread > 0L) {
            val reading = loadingOlder || opened.older == "reading"
            item(key = "older") {
                CompactChip(
                    onClick = {
                        loadingOlder = true
                        olderErr = null
                        scope.launch {
                            try {
                                Core.call("chat.older", JSONObject().put("station", chat.station).put("thread", effectiveThread))
                            } catch (e: Exception) {
                                olderErr = e.message ?: s(R.string.load_failed)
                            }
                            loadingOlder = false
                        }
                    },
                    enabled = !reading,
                    label = { Text(if (reading) s(R.string.loading_dots) else s(R.string.load_older_msgs), fontSize = 12.sp) },
                    colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                    border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                )
            }
        }
        if (olderErrorText != null) item(key = "olderErr") { Note(olderErrorText, Amber) }
        if (chatErr != null) item { Note(chatErr, Amber) }
        else if (opened == null) item { CircularProgressIndicator() }
        for (e in opened?.messages.orEmpty()) item(key = "e${e.seq}") {
            EntryBubble(
                e = e,
                station = chat.station,
                fallbackSessionKey = fallbackKey,
                onOpenImage = onOpenImage,
            )
        }
        for ((idx, ob) in opened?.outbox.orEmpty().withIndex()) item(key = "ob:${ob.id.ifEmpty { idx.toString() }}") {
            OutboxBubble(
                item = ob,
                busy = busy != null,
                onRetry = { act(s(R.string.act_retry_send), "chat.retry", outboxActionParams(ob.id)) },
                onDiscard = { act(s(R.string.act_discard_send), "chat.discard", outboxActionParams(ob.id)) },
            )
        }
        if (opened?.newer == true && effectiveThread > 0L) {
            item(key = "latest") {
                CompactChip(
                    onClick = {
                        loadingNewer = true
                        scope.launch {
                            try {
                                Core.call("chat.latest", JSONObject().put("station", chat.station).put("thread", effectiveThread))
                                scrollToEnd = true
                            } catch (e: Exception) {
                                error = e.message ?: s(R.string.jump_failed)
                            }
                            loadingNewer = false
                        }
                    },
                    enabled = !loadingNewer,
                    label = { Text(if (loadingNewer) s(R.string.jumping) else s(R.string.back_to_latest), fontSize = 12.sp) },
                    colors = ChipDefaults.outlinedChipColors(contentColor = Orange),
                    border = ChipDefaults.outlinedChipBorder(borderColor = Orange),
                )
            }
        }
        if (working != null) {
            item(key = "working") {
                Working(
                    seconds = ((now - working.second).coerceAtLeast(0)) / 1000,
                    doing = doing,
                )
            }
        } else if (opened?.pending == true) item { Note(s(R.string.creating_session), Faint) }
        else if (!opened?.stateText.isNullOrEmpty() && opened?.decisionCard == null) item { Note(opened!!.stateText, Faint) }
        if (opened != null) {
            addDecisionAndAskItems(
                workspace = workspace,
                station = chat.station,
                effectiveThread = effectiveThread,
                opened = opened,
                busy = busy,
                onAct = { what, callName, params -> act(what, callName, params) },
                onReplyCard = { seq, placeholder -> onReplyCard(currentChat, seq, placeholder) },
            )
        }
        error?.let { item { Note(it, Amber) } }
        busy?.let { item { Note(s(R.string.busy_fmt, it)) } }
        item { Section(s(R.string.section_reply), Faint) }
        item {
            Chip(
                onClick = { onWrite(currentChat) },
                enabled = busy == null,
                label = { Text(s(R.string.write_reply)) },
                secondaryLabel = { Text(s(R.string.write_reply_sub), fontSize = 11.sp) },
                colors = ChipDefaults.primaryChipColors(backgroundColor = Orange),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        for (pair in L10n.quickReplies().chunked(2)) item {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                for (q in pair) CompactChip(
                    onClick = { act(q, "chat.send", sendTextParams(q)) },
                    enabled = busy == null,
                    label = { Text(q, maxLines = 1, fontSize = 12.sp) },
                    colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                    border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                    modifier = Modifier.weight(1f),
                )
            }
        }
        if (opened != null) {
            item { Section(s(R.string.section_actions), Faint) }
            if (agent != null) {
                item(key = "act_history") {
                    Chip(
                        onClick = { onOpenHistory(currentChat, agent.key) },
                        enabled = busy == null,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(s(R.string.action_history), maxLines = 1) },
                        secondaryLabel = { Text(s(R.string.action_history_sub), fontSize = 11.sp) },
                        colors = ChipDefaults.secondaryChipColors(),
                    )
                }
                item(key = "act_model") {
                    Chip(
                        onClick = { onPickModel(currentChat, agent.key) },
                        enabled = busy == null,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(s(R.string.action_model), maxLines = 1) },
                        secondaryLabel = if (modelSummary.isNotEmpty()) ({ Text(modelSummary, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) }) else null,
                        colors = ChipDefaults.secondaryChipColors(),
                    )
                }
            }
            if (opened.pinned != null && fallbackKey.isNotEmpty()) {
                val isPinned = opened.pinned
                item(key = "act_pin") {
                    Chip(
                        onClick = {
                            val p = JSONObject()
                                .put("station", chat.station)
                                .put("session", fallbackKey)
                                .put("pinned", !isPinned)
                            if (effectiveThread > 0L) p.put("thread", effectiveThread)
                            act(if (isPinned) s(R.string.act_unpin) else s(R.string.act_pin), "chat.pin", p)
                        },
                        enabled = busy == null,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(if (isPinned) s(R.string.action_unpin) else s(R.string.action_pin), maxLines = 1) },
                        colors = ChipDefaults.secondaryChipColors(),
                    )
                }
            }
            if (effectiveThread > 0L || fallbackKey.isNotEmpty()) {
                val isArchived = opened.archived
                if (confirmArchive) {
                    item(key = "act_archive_warn") {
                        Note(opened.watchAsk.ifEmpty { s(R.string.archive_confirm_warn) }, Amber)
                    }
                    item(key = "act_archive_confirm") {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                            CompactChip(
                                onClick = { doArchive(true) },
                                enabled = busy == null,
                                label = { Text(s(R.string.archive_confirm_btn), fontSize = 11.sp) },
                                colors = ChipDefaults.primaryChipColors(backgroundColor = Red),
                                modifier = Modifier.weight(1f),
                            )
                            CompactChip(
                                onClick = { confirmArchive = false },
                                enabled = busy == null,
                                label = { Text(s(R.string.cancel), fontSize = 11.sp) },
                                colors = ChipDefaults.outlinedChipColors(contentColor = Color.White),
                                border = ChipDefaults.outlinedChipBorder(borderColor = Line),
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                } else {
                    item(key = "act_archive") {
                        val sub = when {
                            isArchived -> s(R.string.archive_sub_archived)
                            opened.archivable -> s(R.string.archive_sub_archivable)
                            opened.watchText.isNotEmpty() -> opened.watchText
                            else -> ""
                        }
                        Chip(
                            onClick = {
                                if (!isArchived && opened.watchAsk.isNotEmpty()) {
                                    confirmArchive = true
                                } else {
                                    doArchive(!isArchived)
                                }
                            },
                            enabled = busy == null,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text(if (isArchived) s(R.string.action_unarchive) else s(R.string.action_archive), maxLines = 1) },
                            secondaryLabel = if (sub.isNotEmpty()) ({ Text(sub, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) }) else null,
                            colors = if (!isArchived && opened.archivable) {
                                ChipDefaults.outlinedChipColors(contentColor = Amber)
                            } else {
                                ChipDefaults.secondaryChipColors()
                            },
                            border = if (!isArchived && opened.archivable) ChipDefaults.outlinedChipBorder(borderColor = Amber) else ChipDefaults.chipBorder(),
                        )
                    }
                }
            }
        }
        item { CompactChip(onClick = onDone, label = { Text(s(R.string.back_to_list), fontSize = 12.sp) }, colors = ChipDefaults.childChipColors(contentColor = Faint)) }
    }
}

/** A line across with a label in its middle: where the conversation ends and what can be done begins. */
@Composable
internal fun Section(label: String, color: Color) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(top = 8.dp, start = 14.dp, end = 14.dp)) {
        Box(Modifier.weight(1f).height(1.dp).background(Line))
        Text(label, color = color, fontSize = 11.sp, modifier = Modifier.padding(horizontal = 8.dp))
        Box(Modifier.weight(1f).height(1.dp).background(Line))
    }
}

/** The working agent: how long it has been at it, and its latest step (its card's line marked now). */
@Composable
private fun Working(seconds: Long, doing: String?) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp)
            .border(1.dp, Orange, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 2.dp, indicatorColor = Orange)
            Text(s(R.string.working_fmt, seconds / 60, seconds % 60), color = Orange, fontSize = 12.sp, modifier = Modifier.padding(start = 6.dp))
        }
        if (!doing.isNullOrBlank()) {
            Text(doing, color = Faint, fontSize = 11.sp, maxLines = 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp))
        }
    }
}

@Composable
private fun EntryBubble(
    e: Entry,
    station: String,
    fallbackSessionKey: String,
    onOpenImage: (String, Attachment) -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp).background(if (e.agent) Bubble else Mine, RoundedCornerShape(12.dp)).padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Text(
            if (e.sending) s(R.string.sending_author, e.author) else e.author,
            fontSize = 10.sp,
            color = if (e.sending) Faint else if (e.agent) Orange else Amber,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
        if (e.blocks.isNotEmpty() || e.text.isNotBlank()) {
            EntryBlocksContent(seq = e.seq, blocks = e.blocks, fallbackText = e.text)
        }
        for (att in e.attachments) {
            val sessionKey = att.owner.ifEmpty { fallbackSessionKey }
            if (att.isImage && sessionKey.isNotEmpty() && !e.sending) {
                LazyImageAttachment(
                    station = station,
                    sessionKey = sessionKey,
                    attachment = att,
                    onOpen = { onOpenImage(sessionKey, att) },
                )
            } else {
                val meta = formatBytes(att.size)
                val label = if (meta.isNotEmpty()) "📎 ${att.name} ($meta)" else "📎 ${att.name}"
                Text(
                    label,
                    fontSize = 11.sp,
                    color = Faint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .padding(top = 4.dp)
                        .fillMaxWidth()
                        .background(Color(0xFF141517), RoundedCornerShape(6.dp))
                        .padding(horizontal = 7.dp, vertical = 4.dp),
                )
            }
        }
    }
}

/** Image attachment: shows a lightweight placeholder until tapped, then loads a downsampled thumbnail on demand. */
@Composable
private fun LazyImageAttachment(
    station: String,
    sessionKey: String,
    attachment: Attachment,
    onOpen: () -> Unit,
) {
    val cacheKey = "$station|$sessionKey|${attachment.storedName}"
    var bitmap by remember(cacheKey) { mutableStateOf(Images.peek(station, sessionKey, attachment.storedName, full = false)) }
    var loading by remember(cacheKey) { mutableStateOf(false) }
    var error by remember(cacheKey) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun fetch() {
        if (loading) return
        loading = true
        error = null
        scope.launch {
            try {
                bitmap = Images.load(station, sessionKey, attachment.storedName, full = false)
            } catch (e: Exception) {
                error = e.message ?: s(R.string.load_failed)
            }
            loading = false
        }
    }

    val loaded = bitmap
    if (loaded != null) {
        val ratio = remember(loaded) {
            (loaded.width.toFloat() / loaded.height.coerceAtLeast(1).toFloat()).coerceIn(0.65f, 2.2f)
        }
        Column(Modifier.padding(top = 6.dp).fillMaxWidth()) {
            Image(
                bitmap = loaded,
                contentDescription = attachment.name,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp, max = 148.dp)
                    .aspectRatio(ratio, matchHeightConstraintsFirst = false)
                    .clip(RoundedCornerShape(8.dp))
                    .background(Color.Black)
                    .clickable(onClick = onOpen),
            )
            Text(
                s(R.string.img_tap_zoom, attachment.name),
                fontSize = 10.sp,
                color = Faint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
    } else {
        val dimText = if (attachment.width > 0 && attachment.height > 0) "${attachment.width}×${attachment.height}" else ""
        val sizeText = formatBytes(attachment.size)
        val meta = listOf(dimText, sizeText).filter { it.isNotEmpty() }.joinToString(" · ")
        Column(
            modifier = Modifier
                .padding(top = 5.dp)
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(Color(0xFF141517))
                .border(1.dp, if (error != null) Amber else Line, RoundedCornerShape(8.dp))
                .clickable(enabled = !loading, onClick = { fetch() })
                .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
            Text(
                "🖼 ${attachment.name}",
                fontSize = 11.sp,
                color = Color.White,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (loading) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 3.dp)) {
                    CircularProgressIndicator(modifier = Modifier.size(10.dp), strokeWidth = 1.5.dp, indicatorColor = Orange)
                    Text(s(R.string.img_loading), fontSize = 10.sp, color = Orange, modifier = Modifier.padding(start = 5.dp))
                }
            } else if (error != null) {
                Text(s(R.string.img_load_retry, error!!), fontSize = 10.sp, color = Amber, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp))
            } else {
                Text(
                    if (meta.isNotEmpty()) s(R.string.img_tap_load_meta, meta) else s(R.string.img_tap_load),
                    fontSize = 10.sp,
                    color = Orange,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
    }
}

/** Full-screen image preview overlay: double-tap to zoom, drag to pan when zoomed, right-swipe to close at 1x. */
@Composable
private fun ImageViewerOverlay(
    station: String,
    sessionKey: String,
    attachment: Attachment,
    onClose: () -> Unit,
) {
    val cacheKey = "$station|$sessionKey|${attachment.storedName}"
    var useFull by remember(cacheKey) { mutableStateOf(false) }
    var isFullLoaded by remember(cacheKey) { mutableStateOf(Images.peek(station, sessionKey, attachment.storedName, full = true) != null) }
    var bitmap by remember(cacheKey) {
        mutableStateOf<ImageBitmap?>(
            Images.peek(station, sessionKey, attachment.storedName, full = true)
                ?: Images.peek(station, sessionKey, attachment.storedName, full = false),
        )
    }
    var loading by remember(cacheKey) { mutableStateOf(bitmap == null) }
    var error by remember(cacheKey) { mutableStateOf<String?>(null) }
    var scale by remember(cacheKey) { mutableStateOf(1f) }
    var offset by remember(cacheKey) { mutableStateOf(Offset.Zero) }
    var boxSize by remember { mutableStateOf(IntSize.Zero) }
    var showControls by remember(cacheKey) { mutableStateOf(true) }

    LaunchedEffect(cacheKey, useFull) {
        if (useFull && !isFullLoaded) {
            loading = true
            error = null
            try {
                bitmap = Images.load(station, sessionKey, attachment.storedName, full = true)
                isFullLoaded = true
            } catch (e: Exception) {
                error = e.message ?: s(R.string.img_full_failed)
                useFull = false
            }
            loading = false
        } else if (bitmap == null) {
            loading = true
            error = null
            try {
                bitmap = Images.load(station, sessionKey, attachment.storedName, full = false)
            } catch (e: Exception) {
                error = e.message ?: s(R.string.load_failed)
            }
            loading = false
        }
    }

    SwipeToDismissBox(
        state = rememberSwipeToDismissBoxState(),
        backgroundKey = "imgBg:$cacheKey",
        contentKey = "imgFg:$cacheKey",
        hasBackground = scale <= 1.05f,
        onDismissed = onClose,
    ) { isBackground ->
        if (isBackground) {
            Box(Modifier.fillMaxSize().background(Color.Transparent))
        } else {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black)
                    .onSizeChanged { boxSize = it }
                    .pointerInput(cacheKey) {
                        detectTapGestures(
                            onTap = { showControls = !showControls },
                            onDoubleTap = {
                                if (scale > 1.05f) {
                                    scale = 1f
                                    offset = Offset.Zero
                                } else {
                                    scale = 2.4f
                                    offset = Offset.Zero
                                }
                            },
                        )
                    }
                    .then(
                        if (scale > 1.05f) {
                            Modifier.pointerInput(scale, boxSize) {
                                detectDragGestures { change, dragAmount ->
                                    change.consume()
                                    val maxX = boxSize.width * (scale - 1f) / 2f
                                    val maxY = boxSize.height * (scale - 1f) / 2f
                                    offset = Offset(
                                        x = (offset.x + dragAmount.x).coerceIn(-maxX, maxX),
                                        y = (offset.y + dragAmount.y).coerceIn(-maxY, maxY),
                                    )
                                }
                            }
                        } else {
                            Modifier
                        },
                    ),
                contentAlignment = Alignment.Center,
            ) {
                val bmp = bitmap
                if (bmp != null) {
                    Image(
                        bitmap = bmp,
                        contentDescription = attachment.name,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxSize()
                            .graphicsLayer(
                                scaleX = scale,
                                scaleY = scale,
                                translationX = offset.x,
                                translationY = offset.y,
                            ),
                    )
                }
                if (loading) {
                    Box(
                        modifier = Modifier.background(Color(0xAA000000), RoundedCornerShape(16.dp)).padding(10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(22.dp), indicatorColor = Orange)
                    }
                }
                if (error != null && bmp == null && !loading) {
                    Note(error!!, Amber)
                }
                if (showControls) {
                    Text(
                        attachment.name,
                        fontSize = 11.sp,
                        color = Color.White,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center,
                        modifier = Modifier
                            .align(Alignment.TopCenter)
                            .padding(top = 14.dp, start = 28.dp, end = 28.dp)
                            .background(Color(0xAA181818), RoundedCornerShape(10.dp))
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
                    ) {
                        if (error != null && bmp != null) {
                            Text(error!!, fontSize = 10.sp, color = Amber, maxLines = 1, modifier = Modifier.padding(bottom = 3.dp))
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (scale > 1.05f) {
                                Text(
                                    "1x",
                                    fontSize = 11.sp,
                                    color = Color.White,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(Color(0xCC282828))
                                        .clickable {
                                            scale = 1f
                                            offset = Offset.Zero
                                        }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            } else if (!isFullLoaded && !loading) {
                                Text(
                                    s(R.string.img_original),
                                    fontSize = 11.sp,
                                    color = Orange,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(Color(0xCC282828))
                                        .clickable { useFull = true }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                )
                            }
                            Text(
                                s(R.string.back),
                                fontSize = 11.sp,
                                color = Color.White,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(Color(0xCC282828))
                                    .clickable(onClick = onClose)
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

// --- new chat, station picker, model/runtime/effort picker ---

@Composable
private fun NewChatScreen(
    newChatState: Pair<Any?, String?>,
    onPickStation: () -> Unit,
    onPickModel: (String) -> Unit,
    onCreated: (Chat) -> Unit,
    onCancel: () -> Unit,
) {
    val (rawVal, topicErr) = newChatState
    val info = newChatOf(rawVal)
    var text by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun start() {
        val st = info?.station ?: return
        if (creating) return
        creating = true
        error = null
        val trimmed = text.trim()
        scope.launch {
            try {
                val req = JSONObject().put("station", st.station)
                if (info.next.isNotEmpty()) req.put("key", info.next)
                val created = Core.call("newChat.create", req) as? JSONObject
                val key = created?.optString("key").orEmpty()
                if (key.isEmpty()) throw IllegalStateException(s(R.string.new_chat_no_key))
                if (trimmed.isNotEmpty()) {
                    Core.call("chat.send", JSONObject().put("station", st.station).put("session", key).put("text", trimmed))
                }
                onCreated(
                    Chat(
                        station = st.station,
                        thread = 0L,
                        title = s(R.string.new_chat_title),
                        line = trimmed,
                        tone = if (trimmed.isNotEmpty()) "busy" else "done",
                        unread = false,
                        pinned = false,
                        stationName = st.name,
                        session = key,
                    ),
                )
            } catch (e: Exception) {
                error = e.message ?: s(R.string.new_chat_failed)
                creating = false
            }
        }
    }
    val stationText = when {
        info == null -> s(R.string.loading)
        info.station == null -> s(R.string.no_online_station)
        info.autoStation -> s(R.string.station_auto_fmt, info.station.name)
        else -> info.station.name
    }
    val modelSummary = formatModelSummary(info)
    Page(state = rememberScalingLazyListState(initialCenterItemIndex = 0, initialCenterItemScrollOffset = 0), topAligned = true) {
        item { Text(s(R.string.new_chat_title), color = Color(0xFFE5E7EB), fontSize = 11.5.sp, lineHeight = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(vertical = 1.dp)) }
        if (topicErr != null) item { Note(topicErr, Amber) }
        else if (info == null) item { CircularProgressIndicator() }
        if (info != null) {
            if (info.problem.isNotEmpty()) item { Note(info.problem, Amber) }
            item(key = "new_input") {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 6.dp)
                        .clip(RoundedCornerShape(13.dp))
                        .background(CardBg)
                        .border(1.dp, Orange.copy(alpha = 0.5f), RoundedCornerShape(13.dp))
                        .padding(horizontal = 10.dp, vertical = 7.5.dp),
                ) {
                    if (text.isEmpty()) {
                        Text(s(R.string.new_chat_placeholder), color = Faint, fontSize = 10.5.sp, lineHeight = 13.sp)
                    }
                    BasicTextField(
                        value = text,
                        onValueChange = { text = it },
                        textStyle = TextStyle(color = Color.White, fontSize = 11.5.sp),
                        cursorBrush = SolidColor(Orange),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { start() }),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
            error?.let { item { Note(it, Amber) } }
            item(key = "new_submit") {
                val canStart = !creating && info.station != null && !info.waiting && info.problem.isEmpty()
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(30.dp)
                        .clip(RoundedCornerShape(15.dp))
                        .background(
                            if (canStart) Brush.verticalGradient(listOf(Color(0xFFDC6F3A), Color(0xFFC45828)))
                            else Brush.verticalGradient(listOf(Color(0xFF4A3126), Color(0xFF4A3126))),
                        )
                        .clickable(enabled = canStart, onClick = { start() }),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        if (creating) s(R.string.new_chat_creating) else if (text.isNotBlank()) s(R.string.new_chat_send_create) else s(R.string.new_chat_title),
                        color = if (canStart) Color.White else Color(0xFF9E8A80),
                        fontSize = 11.sp,
                        lineHeight = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
            item(key = "new_model_cfg") {
                SettingsRowCard(
                    title = s(R.string.new_chat_model_cfg),
                    subtitle = modelSummary,
                    enabled = !creating && info.station != null && !info.waiting && !info.presetModel,
                    onClick = { info.station?.let { onPickModel(it.station) } },
                )
            }
            item(key = "new_station_cfg") {
                SettingsRowCard(
                    title = s(R.string.new_chat_station_cfg),
                    subtitle = stationText,
                    enabled = !creating && !info.presetStations && (info.stations.isNotEmpty() || info.autoPoolCount > 0),
                    onClick = onPickStation,
                )
            }
        }
        item { CompactChip(onClick = onCancel, label = { Text(s(R.string.cancel), fontSize = 12.sp) }, colors = ChipDefaults.childChipColors(contentColor = Faint)) }
    }
}

@Composable
private fun StationPickScreen(
    workspace: String,
    newChatState: Pair<Any?, String?>,
    onDone: () -> Unit,
) {
    val (rawVal, topicErr) = newChatState
    val info = newChatOf(rawVal)
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun pick(params: JSONObject) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                Core.call("newChat.pick", params.put("scope", workspace))
                onDone()
            } catch (e: Exception) {
                error = e.message ?: s(R.string.switch_failed)
                busy = false
            }
        }
    }
    Page {
        item { ListHeader { Text(s(R.string.pick_station_title), maxLines = 1) } }
        if (topicErr != null) item { Note(topicErr, Amber) }
        else if (info == null) item { CircularProgressIndicator() }
        error?.let { item { Note(it, Amber) } }
        if (info != null) {
            if (info.autoPoolCount > 0 && !info.presetStations) {
                item(key = "auto") {
                    Chip(
                        onClick = { pick(JSONObject().put("autoStation", true)) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(s(R.string.pick_station_auto), maxLines = 1) },
                        secondaryLabel = { Text(s(R.string.pick_station_online_count, info.autoPoolCount), fontSize = 11.sp) },
                        colors = if (info.autoStation) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                    )
                }
            }
            if (info.stations.isEmpty()) {
                item { Note(s(R.string.pick_station_none), Amber) }
            }
            for (st in info.stations) {
                val selected = !info.autoStation && info.station?.id == st.id
                item(key = "st:${st.id}") {
                    Chip(
                        onClick = { pick(JSONObject().put("station", st.id)) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(st.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        secondaryLabel = { Text(if (selected) s(R.string.pick_station_selected) else if (st.online) s(R.string.status_online) else s(R.string.status_offline), fontSize = 11.sp) },
                        colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                    )
                }
            }
        }
        item { CompactChip(onClick = onDone, label = { Text(s(R.string.back), fontSize = 12.sp) }, colors = ChipDefaults.childChipColors(contentColor = Faint)) }
    }
}

@Composable
private fun ModelPickScreen(
    station: String,
    of: String,
    title: String,
    onDone: () -> Unit,
) {
    LaunchedEffect(station, of) {
        runCatching { Core.call("pick.set", JSONObject().put("station", station).put("of", of).put("open", true)) }
    }
    val (pickVal, pickErr) = followState(JSONObject().put("topic", "pick").put("station", station).put("of", of))
    val pick = pickOf(pickVal)
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun draftSet(extra: JSONObject) {
        if (saving) return
        error = null
        scope.launch {
            try {
                Core.call("pick.set", extra.put("station", station).put("of", of))
            } catch (e: Exception) {
                error = e.message ?: s(R.string.model_set_failed)
            }
        }
    }
    fun save(extra: JSONObject = JSONObject()) {
        if (saving) return
        saving = true
        error = null
        scope.launch {
            try {
                Core.call("pick.save", extra.put("station", station).put("of", of))
                onDone()
            } catch (e: Exception) {
                error = e.message ?: s(R.string.model_save_failed)
                saving = false
            }
        }
    }
    Page {
        item { ListHeader { Text(title, maxLines = 1) } }
        if (pickErr != null) item { Note(pickErr, Amber) }
        else if (pick == null) item { CircularProgressIndicator() }
        error?.let { item { Note(it, Amber) } }
        if (pick != null) {
            val currentLine = listOfNotNull(
                pick.modelText.takeIf { it.isNotEmpty() },
                pick.draftEffort.takeIf { it.isNotEmpty() } ?: if (pick.efforts.isNotEmpty()) s(R.string.model_default_effort) else null,
                pick.draftRuntime.takeIf { it.isNotEmpty() }?.let { runtimeLabel(it) },
            ).joinToString(" · ")
            if (currentLine.isNotEmpty()) item { Note(currentLine, Color.White) }
            if (pick.safeModeBlock.isNotEmpty()) item { Note(pick.safeModeBlock, Amber) }
            item(key = "saveTop") {
                Chip(
                    onClick = { save() },
                    enabled = pick.changed && !saving,
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(if (saving) s(R.string.model_saving) else if (pick.changed) s(R.string.model_apply) else s(R.string.model_applied)) },
                    colors = if (pick.changed) ChipDefaults.primaryChipColors(backgroundColor = Orange)
                    else ChipDefaults.outlinedChipColors(contentColor = Faint),
                    border = if (pick.changed) ChipDefaults.chipBorder() else ChipDefaults.outlinedChipBorder(borderColor = Line),
                )
            }
            if (pick.combos.isNotEmpty()) {
                item { Section(s(R.string.model_sec_combos), Faint) }
                for ((idx, c) in pick.combos.take(5).withIndex()) {
                    item(key = "combo:$idx:${c.model}:${c.runtime}:${c.effort}") {
                        Chip(
                            onClick = {
                                val p = JSONObject().put("model", c.model)
                                if (c.runtime.isNotEmpty()) p.put("runtime", c.runtime)
                                p.put("effort", c.effort.ifEmpty { JSONObject.NULL })
                                save(p)
                            },
                            enabled = !saving,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text(c.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            secondaryLabel = if (c.text.isNotEmpty()) ({ Text(c.text, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) }) else null,
                            colors = if (c.selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                        )
                    }
                }
            }
            if (pick.options.isNotEmpty()) {
                item { Section(s(R.string.model_sec_models), Faint) }
                val ordered = pick.options.sortedByDescending { it.liked }
                for (o in ordered) {
                    val selected = o.model == pick.draftModel
                    item(key = "m:${o.model}") {
                        Chip(
                            onClick = { draftSet(JSONObject().put("model", o.model)) },
                            enabled = !saving,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text((if (o.liked) "★ " else "") + o.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            secondaryLabel = if (o.usualText.isNotEmpty()) ({ Text(o.usualText, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 11.sp) }) else null,
                            colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange) else ChipDefaults.secondaryChipColors(),
                        )
                    }
                }
            }
            if (pick.efforts.isNotEmpty()) {
                item { Section(s(R.string.model_sec_effort), Faint) }
                val allEfforts = listOf("") + pick.efforts
                for (pair in allEfforts.chunked(2)) {
                    item(key = "eff:${pair.joinToString(",")}") {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                            for (eff in pair) {
                                val selected = eff == pick.draftEffort
                                CompactChip(
                                    onClick = { draftSet(JSONObject().put("effort", eff.ifEmpty { JSONObject.NULL })) },
                                    enabled = !saving,
                                    label = { Text(if (eff.isEmpty()) s(R.string.model_effort_default) else eff, maxLines = 1, fontSize = 11.sp) },
                                    colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange)
                                    else ChipDefaults.outlinedChipColors(contentColor = Color.White),
                                    border = if (selected) ChipDefaults.chipBorder() else ChipDefaults.outlinedChipBorder(borderColor = Line),
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }
            if (!pick.runtimeFixed && pick.runtimes.size > 1) {
                item { Section(s(R.string.model_sec_runtime), Faint) }
                for (pair in pick.runtimes.chunked(2)) {
                    item(key = "rt:${pair.joinToString(",")}") {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp)) {
                            for (rt in pair) {
                                val selected = rt == pick.draftRuntime
                                CompactChip(
                                    onClick = { draftSet(JSONObject().put("runtime", rt)) },
                                    enabled = !saving,
                                    label = { Text(runtimeLabel(rt), maxLines = 1, fontSize = 11.sp) },
                                    colors = if (selected) ChipDefaults.primaryChipColors(backgroundColor = Orange)
                                    else ChipDefaults.outlinedChipColors(contentColor = Color.White),
                                    border = if (selected) ChipDefaults.chipBorder() else ChipDefaults.outlinedChipBorder(borderColor = Line),
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }
            if (pick.changed) {
                item(key = "saveBottom") {
                    Chip(
                        onClick = { save() },
                        enabled = !saving,
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(if (saving) s(R.string.model_saving) else s(R.string.model_apply)) },
                        colors = ChipDefaults.primaryChipColors(backgroundColor = Orange),
                    )
                }
            }
        }
        item { CompactChip(onClick = onDone, label = { Text(s(R.string.back), fontSize = 12.sp) }, colors = ChipDefaults.childChipColors(contentColor = Faint)) }
    }
}

// --- writing a reply: the system's keyboard, or speech where the watch has a recognizer ---

@Composable
private fun WriteScreen(
    chat: Chat,
    replySeq: Long = 0L,
    placeholder: String = "",
    onDone: () -> Unit,
) {
    val isCardReply = replySeq > 0L && chat.thread > 0L
    var text by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    val context = androidx.compose.ui.platform.LocalContext.current
    val langTag = L10n.langTag
    val speech = remember(langTag) {
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, L10n.speechLocaleTag())
    }
    val canSpeak = remember(langTag) { speech.resolveActivity(context.packageManager) != null }
    val listen = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val said = r.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
        if (!said.isNullOrBlank()) text = if (text.isEmpty()) said else "$text $said"
    }
    fun send() {
        val t = text.trim()
        if (t.isEmpty() || sending) return
        sending = true
        scope.launch {
            try {
                if (isCardReply) {
                    Core.call(
                        "decision.reply",
                        JSONObject()
                            .put("station", chat.station)
                            .put("thread", chat.thread)
                            .put("seq", replySeq)
                            .put("text", t),
                    )
                } else {
                    val params = JSONObject().put("station", chat.station).put("text", t).apply {
                        if (chat.thread > 0L) put("thread", chat.thread) else put("session", chat.session)
                    }
                    Core.call("chat.send", params)
                }
                onDone()
            } catch (e: Exception) {
                error = e.message
            }
            sending = false
        }
    }
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    Page {
        item { ListHeader { Text(if (isCardReply) s(R.string.write_answer_title) else s(R.string.write_reply_title), maxLines = 1) } }
        item {
            Box(
                Modifier.fillMaxWidth().padding(horizontal = 6.dp).background(Bubble, RoundedCornerShape(12.dp)).padding(10.dp),
            ) {
                if (text.isEmpty() && placeholder.isNotEmpty()) {
                    Text(placeholder, color = Faint, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                BasicTextField(
                    value = text,
                    onValueChange = { text = it },
                    textStyle = TextStyle(color = Color.White, fontSize = 15.sp),
                    cursorBrush = SolidColor(Orange),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { send() }),
                    modifier = Modifier.fillMaxWidth().focusRequester(focus),
                )
            }
        }
        if (canSpeak) item { Chip(onClick = { listen.launch(speech) }, label = { Text(s(R.string.voice_input)) }, colors = ChipDefaults.secondaryChipColors(), modifier = Modifier.fillMaxWidth()) }
        error?.let { item { Note(it, Amber) } }
        item {
            Chip(
                onClick = { send() },
                enabled = text.isNotBlank() && !sending,
                label = { Text(if (sending) s(R.string.sending_dots) else if (isCardReply) s(R.string.submit_answer) else s(R.string.send)) },
                colors = ChipDefaults.primaryChipColors(backgroundColor = if (isCardReply) Amber else Orange, contentColor = if (isCardReply) Color.Black else Color.White),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item { CompactChip(onClick = onDone, label = { Text(s(R.string.cancel), fontSize = 12.sp) }, colors = ChipDefaults.childChipColors(contentColor = Faint)) }
    }
}
