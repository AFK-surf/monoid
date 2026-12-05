package fail.still.watch

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.Text
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** Plays the brand cold-start splash strictly once per app process launch. */
internal object BootSplashState {
    @Volatile
    var played: Boolean = false
}

private val EaseOutExpo = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)
private val TerracottaLight = Color(0xFFF7A172)
private val TerracottaMid = Color(0xFFE06B35)
private val TerracottaDeep = Color(0xFF9C4018)
private val FaceCardBg = Color(0xFF1C1D20)
private val FaceCheek = Color(0xFFF6BC9F)

private suspend fun Animatable<Float, *>.blinkOnce() {
    animateTo(0.06f, tween(durationMillis = 100, easing = FastOutSlowInEasing))
    delay(35)
    animateTo(1f, tween(durationMillis = 125, easing = FastOutSlowInEasing))
}

/**
 * Full-bleed circular OLED cold-start animation:
 * 1. Terracotta sweep ring draws clockwise around the watch perimeter (0 -> 360°).
 * 2. Rounded still.fail face card pops in with subtle spring easing + warm radial glow.
 * 3. Signature eye blink right as the ring closes full circle, then keeps blinking naturally
 *    (alternating single and playful double blinks) with an orbiting bezel shimmer while loading.
 * 4. Cross-fades smoothly into the live first screen once both the intro blink and data load complete.
 */
@Composable
internal fun BrandBootSplash(
    ready: Boolean,
    canSkip: Boolean = ready,
    statusHint: String,
    bootError: String?,
    onRetry: () -> Unit,
    onFinished: () -> Unit,
) {
    val ringSweep = remember { Animatable(0f) }
    val faceScale = remember { Animatable(0.76f) }
    val faceAlpha = remember { Animatable(0f) }
    val eyeScaleY = remember { Animatable(1f) }
    val wordAlpha = remember { Animatable(0f) }
    val wordOffsetDp = remember { Animatable(8f) }
    val glowAlpha = remember { Animatable(0f) }
    val shimmerDeg = remember { Animatable(0f) }
    val hintAlpha = remember { Animatable(0f) }
    val exitAlpha = remember { Animatable(1f) }
    val exitScale = remember { Animatable(1f) }

    var minSequenceDone by remember { mutableStateOf(false) }
    var tapSkip by remember { mutableStateOf(false) }
    var exiting by remember { mutableStateOf(false) }

    // Primary cold-start choreography (runs concurrently with Core.startAsync + chats sync)
    LaunchedEffect(Unit) {
        // Warm terracotta ambient glow + perimeter ring sweep
        launch {
            glowAlpha.animateTo(1f, tween(durationMillis = 720, easing = FastOutSlowInEasing))
        }
        launch {
            delay(50)
            ringSweep.animateTo(360f, tween(durationMillis = 820, easing = EaseOutExpo))
        }
        // Center face card pops in with gentle spring
        launch {
            delay(110)
            launch { faceAlpha.animateTo(1f, tween(durationMillis = 280, easing = FastOutSlowInEasing)) }
            faceScale.animateTo(
                1f,
                spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessLow),
            )
        }
        // Wordmark softly rises into place
        launch {
            delay(320)
            launch { wordAlpha.animateTo(0.92f, tween(durationMillis = 360, easing = FastOutSlowInEasing)) }
            wordOffsetDp.animateTo(0f, tween(durationMillis = 380, easing = EaseOutExpo))
        }
        // Signature eye blink as the terracotta ring closes full circle
        delay(820)
        eyeScaleY.blinkOnce()
        delay(140)
        minSequenceDone = true
    }

    // While chat list / station sync is still running after the intro blink, keep the watch face alive:
    // silky comet-tail shimmer orbiting the ring + fixed-bottom status hint + continuous blinking.
    LaunchedEffect(minSequenceDone, ready, exiting) {
        if (!minSequenceDone || ready || exiting) return@LaunchedEffect
        launch {
            delay(100)
            hintAlpha.animateTo(1f, tween(durationMillis = 260, easing = FastOutSlowInEasing))
        }
        launch {
            while (isActive && !exiting && !ready) {
                shimmerDeg.snapTo(0f)
                shimmerDeg.animateTo(360f, tween(durationMillis = 1750, easing = LinearEasing))
            }
        }
        launch {
            var beat = 0
            while (isActive && !exiting && !ready) {
                delay(if (beat == 0) 650L else 900L)
                if (exiting || ready) break
                eyeScaleY.blinkOnce()
                // Alternate single blink and playful quick double-blink so waiting feels alive
                if (beat % 2 == 1 && !exiting && !ready) {
                    delay(130)
                    if (!exiting && !ready) eyeScaleY.blinkOnce()
                }
                beat++
            }
        }
    }

    // Smooth exit once both app content (chat list / login QR) is ready and the intro blink finished,
    // or immediately if the user tapped to skip once skippable.
    LaunchedEffect(ready, canSkip, minSequenceDone, tapSkip, bootError) {
        if (bootError != null || exiting) return@LaunchedEffect
        val shouldExit = (ready && minSequenceDone) || (tapSkip && (ready || (canSkip && minSequenceDone)))
        if (shouldExit) {
            exiting = true
            launch { eyeScaleY.animateTo(1f, tween(durationMillis = 90, easing = FastOutSlowInEasing)) }
            launch { exitScale.animateTo(1.055f, tween(durationMillis = 260, easing = FastOutSlowInEasing)) }
            exitAlpha.animateTo(0f, tween(durationMillis = 260, easing = FastOutSlowInEasing))
            BootSplashState.played = true
            onFinished()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer {
                alpha = exitAlpha.value
                scaleX = exitScale.value
                scaleY = exitScale.value
            }
            .background(Color.Black)
            .pointerInput(ready, canSkip, minSequenceDone) {
                detectTapGestures {
                    if (ready || (canSkip && minSequenceDone)) tapSkip = true
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        // Layer 1: Warm terracotta OLED radial halo + perimeter sweep ring
        Canvas(modifier = Modifier.fillMaxSize()) {
            val minDim = size.minDimension
            val center = Offset(size.width / 2f, size.height / 2f)

            // Subtle warm terracotta studio halo behind center face
            val ga = glowAlpha.value
            if (ga > 0.005f) {
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            TerracottaMid.copy(alpha = 0.24f * ga),
                            TerracottaMid.copy(alpha = 0.08f * ga),
                            Color.Transparent,
                        ),
                        center = center,
                        radius = minDim * 0.48f,
                    ),
                    radius = minDim * 0.48f,
                    center = center,
                )
            }

            // Perimeter watch ring geometry
            val ringInset = 10.dp.toPx()
            val arcDiameter = minDim - ringInset * 2f
            val arcTopLeft = Offset(
                (size.width - arcDiameter) / 2f,
                (size.height - arcDiameter) / 2f,
            )
            val arcSize = Size(arcDiameter, arcDiameter)

            // Faint bezel guide circle
            drawArc(
                color = Color.White.copy(alpha = 0.07f),
                startAngle = -90f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = arcTopLeft,
                size = arcSize,
                style = Stroke(width = 1.5.dp.toPx()),
            )

            val sweep = ringSweep.value
            if (sweep > 0.5f) {
                val ringBrush = Brush.sweepGradient(
                    0.0f to TerracottaLight,
                    0.45f to TerracottaMid,
                    0.82f to TerracottaDeep,
                    1.0f to TerracottaLight,
                    center = center,
                )
                rotate(degrees = -90f, pivot = center) {
                    // Soft glow under the active terracotta sweep
                    drawArc(
                        brush = ringBrush,
                        startAngle = 0f,
                        sweepAngle = sweep,
                        useCenter = false,
                        topLeft = arcTopLeft,
                        size = arcSize,
                        alpha = 0.30f,
                        style = Stroke(width = 7.dp.toPx(), cap = StrokeCap.Round),
                    )
                    // Primary crisp terracotta ring
                    drawArc(
                        brush = ringBrush,
                        startAngle = 0f,
                        sweepAngle = sweep,
                        useCenter = false,
                        topLeft = arcTopLeft,
                        size = arcSize,
                        style = Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round),
                    )
                }

                // Orbiting comet-tail highlight while chat list / station sync is still loading
                if (minSequenceDone && !ready && bootError == null) {
                    val cometBrush = Brush.sweepGradient(
                        0.00f to Color.Transparent,
                        0.08f to TerracottaLight.copy(alpha = 0.25f),
                        0.17f to TerracottaLight.copy(alpha = 0.88f),
                        0.21f to Color(0xFFFFE4D4),
                        0.23f to Color.Transparent,
                        1.00f to Color.Transparent,
                        center = center,
                    )
                    rotate(degrees = -90f + shimmerDeg.value, pivot = center) {
                        drawArc(
                            brush = cometBrush,
                            startAngle = 0f,
                            sweepAngle = 82f,
                            useCenter = false,
                            topLeft = arcTopLeft,
                            size = arcSize,
                            alpha = 0.48f,
                            style = Stroke(width = 8.dp.toPx(), cap = StrokeCap.Round),
                        )
                        drawArc(
                            brush = cometBrush,
                            startAngle = 0f,
                            sweepAngle = 82f,
                            useCenter = false,
                            topLeft = arcTopLeft,
                            size = arcSize,
                            style = Stroke(width = 3.4.dp.toPx(), cap = StrokeCap.Round),
                        )
                    }
                }
            }
        }

        // Layer 2: Center still.fail rounded face card + wordmark + optional status/retry
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
            modifier = Modifier.padding(horizontal = 24.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(82.dp)
                    .graphicsLayer {
                        val s = faceScale.value
                        scaleX = s
                        scaleY = s
                        alpha = faceAlpha.value
                    }
                    .clip(RoundedCornerShape(21.dp))
                    .background(FaceCardBg)
                    .border(1.dp, Color.White.copy(alpha = 0.14f), RoundedCornerShape(21.dp)),
            ) {
                Canvas(modifier = Modifier.fillMaxSize()) {
                    val w = size.width
                    val h = size.height
                    // Exact icon-stable.svg geometry (1024x1024 viewBox)
                    val eyeR = w * (67.59f / 1024f)
                    val eyeY = h * (487.42f / 1024f)
                    val leftEyeX = w * (331.78f / 1024f)
                    val rightEyeX = w * (692.22f / 1024f)
                    val sy = eyeScaleY.value

                    // Left eye (blinks vertically around its own center)
                    scale(scaleX = 1f, scaleY = sy, pivot = Offset(leftEyeX, eyeY)) {
                        drawCircle(color = Color.White, radius = eyeR, center = Offset(leftEyeX, eyeY))
                    }
                    // Right eye
                    scale(scaleX = 1f, scaleY = sy, pivot = Offset(rightEyeX, eyeY)) {
                        drawCircle(color = Color.White, radius = eyeR, center = Offset(rightEyeX, eyeY))
                    }

                    // Warm peach cheeks
                    val cheekW = w * (147.46f / 1024f)
                    val cheekH = h * (79.87f / 1024f)
                    val cheekY = h * (694.27f / 1024f)
                    val cheekRadius = CornerRadius(cheekH / 2f, cheekH / 2f)

                    drawRoundRect(
                        color = FaceCheek,
                        topLeft = Offset(w * (143.36f / 1024f), cheekY),
                        size = Size(cheekW, cheekH),
                        cornerRadius = cheekRadius,
                    )
                    drawRoundRect(
                        color = FaceCheek,
                        topLeft = Offset(w * (733.18f / 1024f), cheekY),
                        size = Size(cheekW, cheekH),
                        cornerRadius = cheekRadius,
                    )
                }
            }

            Spacer(Modifier.height(12.dp))

            Text(
                text = buildAnnotatedString {
                    withStyle(SpanStyle(color = Color(0xFFF2F4F8), fontWeight = FontWeight.SemiBold)) {
                        append("still.")
                    }
                    withStyle(SpanStyle(color = Color(0xFFEC7E4B), fontWeight = FontWeight.SemiBold)) {
                        append("fail")
                    }
                },
                fontSize = 13.sp,
                letterSpacing = 0.6.sp,
                modifier = Modifier.graphicsLayer {
                    alpha = wordAlpha.value
                    translationY = wordOffsetDp.value.dp.toPx()
                },
            )

            if (bootError != null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    text = bootError,
                    color = Red,
                    fontSize = 10.sp,
                    maxLines = 2,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(6.dp))
                CompactChip(
                    onClick = onRetry,
                    label = { Text(s(R.string.retry), fontSize = 11.sp) },
                )
            }
        }

        // Fixed-bottom live loading status so the center face never shifts vertically
        if (bootError == null && minSequenceDone && !ready && statusHint.isNotEmpty()) {
            Text(
                text = statusHint,
                color = Faint,
                fontSize = 10.sp,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 26.dp, start = 34.dp, end = 34.dp)
                    .graphicsLayer { alpha = hintAlpha.value },
            )
        }
    }
}
