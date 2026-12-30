package expo.modules.orcavoicechat

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Display
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Pure WeChat-style native Android system overlay (`TYPE_APPLICATION_OVERLAY`).
 * Never steals keyboard focus (`FLAG_NOT_FOCUSABLE`), supports free dragging with smooth edge snap,
 * persists last docked edge + Y ratio, and opens an inline quick-action bar in any third-party app.
 */
internal class FloatingVoiceBubbleView(
  private val serviceContext: Context,
  private val onAction: (String) -> Unit,
  private val onDiag: (stage: String, detail: String) -> Unit = { _, _ -> },
  private val onQuickHoldChanged: (Boolean) -> Unit = {}
) {
  companion object {
    private const val PREFS_NAME = "orca_voice_floating_bubble"
    private const val KEY_EDGE = "edge"
    private const val KEY_Y_RATIO = "y_ratio"
    private const val BUBBLE_SIZE_DP = 58
    private const val EDGE_MARGIN_DP = 10
    private const val TOP_EXTRA_MARGIN_DP = 12
    private const val BOTTOM_EXTRA_MARGIN_DP = 24
    private const val AUTO_COLLAPSE_MS = 6_000L
    private const val LONG_PRESS_MS = 280L
    private const val QUICK_CANCEL_SLIDE_DP = 60
    private const val QUICK_MIN_RECORD_MS = 400L
  }

  private val overlayContextPair: Pair<Context, String> = createOverlayContext(serviceContext)
  private val context: Context = overlayContextPair.first
  private val contextKind: String = overlayContextPair.second
  private val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
  private val prefs = serviceContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
  private val handler = Handler(Looper.getMainLooper())
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val density: Float
    get() = context.resources.displayMetrics.density.takeIf { it > 0f }
      ?: Resources.getSystem().displayMetrics.density

  private fun createOverlayContext(base: Context): Pair<Context, String> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      try {
        val dm = base.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
        val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
        if (display != null) {
          val winCtx = base
            .createDisplayContext(display)
            .createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
          return winCtx to "windowCtx"
        }
      } catch (_: Exception) {
      }
    }
    return base to "serviceCtx"
  }

  private var rootContainer: LinearLayout? = null
  private var bubbleFrame: FrameLayout? = null
  private var glyphView: BubbleGlyphView? = null
  private var timerText: TextView? = null
  private var stripScroller: HorizontalScrollView? = null
  private var actionStrip: LinearLayout? = null
  private var resumeBtn: TextView? = null
  private var muteBtn: TextView? = null
  private var replayBtn: TextView? = null
  private var openAppBtn: TextView? = null
  private var hangupBtn: TextView? = null
  private var layoutParams: WindowManager.LayoutParams? = null

  private var attached = false
  private var expanded = false
  private var isDragging = false
  private var quickHolding = false
  private var quickCancelling = false
  private var quickHoldStartedAtMs = 0L
  private var dockedEdge: String = prefs.getString(KEY_EDGE, "right") ?: "right"
  private var savedYRatio: Float = prefs.getFloat(KEY_Y_RATIO, 0.36f).coerceIn(0f, 1f)
  private var snapAnimator: ValueAnimator? = null
  private var currentState: FloatingBubbleState = FloatingBubbleState()

  private val timerTick = object : Runnable {
    override fun run() {
      if (!attached) return
      updateTimerLabel()
      if (needsTimerTick()) {
        handler.postDelayed(this, if (quickHolding) 150L else 1_000L)
      }
    }
  }

  private fun needsTimerTick(): Boolean {
    if (!attached) return false
    if (quickHolding) return true
    return currentState.mode == "call" &&
      currentState.phase != "speaking" &&
      currentState.phase != "sending" &&
      currentState.phase != "waiting_reply" &&
      !currentState.focusPaused &&
      !currentState.muted
  }

  private fun syncTimerTick() {
    handler.removeCallbacks(timerTick)
    updateTimerLabel()
    if (needsTimerTick()) {
      handler.postDelayed(timerTick, if (quickHolding) 150L else 1_000L)
    }
  }

  private val autoCollapseTask = Runnable {
    if (attached && expanded) {
      setExpanded(false)
    }
  }

  val isAttached: Boolean
    get() = attached

  fun attach(state: FloatingBubbleState): String? {
    currentState = state
    if (attached) {
      update(state)
      return null
    }
    return try {
      val container = buildViews()
      val bounds = computeSafeBounds()
      val bubblePx = dp(BUBBLE_SIZE_DP)
      val startX = if (dockedEdge == "left") bounds.minX else bounds.maxX
      val startY = (bounds.minY + ((bounds.maxY - bounds.minY) * savedYRatio)).roundToInt()
        .coerceIn(bounds.minY, bounds.maxY)

      val overlayType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
      } else {
        @Suppress("DEPRECATION")
        WindowManager.LayoutParams.TYPE_PHONE
      }

      val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        overlayType,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
          WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
          WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT
      ).apply {
        gravity = Gravity.TOP or Gravity.START
        x = startX
        y = startY
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          layoutInDisplayCutoutMode =
            WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
      }

      container.visibility = View.VISIBLE
      container.alpha = 1f
      val canDraw = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Settings.canDrawOverlays(serviceContext)
      } else {
        true
      }
      onDiag(
        "overlay.show.try",
        "canDraw=$canDraw ctx=$contextKind mode=${state.mode} screen=${bounds.screenWidth}x${bounds.screenHeight} x=$startX y=$startY"
      )

      rootContainer = container
      layoutParams = params
      applyStateToViews(state)
      container.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
        if (!attached || isDragging) return@addOnLayoutChangeListener
        val newW = right - left
        val newH = bottom - top
        val oldW = oldRight - oldLeft
        val oldH = oldBottom - oldTop
        if (newW > 0 && (newW != oldW || newH != oldH)) {
          handler.post { reclampAnchoredWindow(newW, newH) }
        }
      }
      val wm = windowManager ?: return "no_window_manager"
      wm.addView(container, params)
      attached = true
      expanded = false
      syncTimerTick()
      bubbleFrame?.minimumWidth = bubblePx
      bubbleFrame?.minimumHeight = bubblePx
      reclampAnchoredWindow()
      onDiag(
        "overlay.add.ok",
        "x=${params.x} y=${params.y} edge=$dockedEdge mode=${state.mode}"
      )
      null
    } catch (e: Exception) {
      val err = "${e.javaClass.simpleName}: ${e.message ?: "overlay_add_view_failed"}"
      onDiag("overlay.add.err", err)
      detach()
      err
    }
  }

  fun update(state: FloatingBubbleState) {
    val widthMayChange =
      state.mode != currentState.mode ||
        state.focusPaused != currentState.focusPaused ||
        state.muted != currentState.muted
    currentState = state
    if (!attached) return
    applyStateToViews(state)
    syncTimerTick()
    if (expanded && widthMayChange && !isDragging) {
      reclampAnchoredWindow()
    }
  }

  fun onConfigurationChanged() {
    if (!attached) return
    applyStateToViews(currentState)
    reclampAnchoredWindow()
  }

  fun detach() {
    handler.removeCallbacksAndMessages(null)
    snapAnimator?.cancel()
    snapAnimator = null
    val view = rootContainer
    if (attached && view != null) {
      try {
        windowManager?.removeViewImmediate(view)
      } catch (_: Exception) {
        try {
          windowManager?.removeView(view)
        } catch (_: Exception) {
        }
      }
    }
    attached = false
    expanded = false
    isDragging = false
    quickHolding = false
    quickCancelling = false
    quickHoldStartedAtMs = 0L
    rootContainer = null
    bubbleFrame = null
    glyphView = null
    timerText = null
    stripScroller = null
    actionStrip = null
    resumeBtn = null
    muteBtn = null
    replayBtn = null
    openAppBtn = null
    hangupBtn = null
    layoutParams = null
  }

  private fun buildViews(): LinearLayout {
    val container = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      clipChildren = false
      clipToPadding = false
    }

    val bubblePx = dp(BUBBLE_SIZE_DP)
    val bubble = FrameLayout(context).apply {
      layoutParams = LinearLayout.LayoutParams(bubblePx, bubblePx)
      elevation = dp(8).toFloat()
      isClickable = true
    }

    val innerStack = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
    }

    val glyph = BubbleGlyphView(context).apply {
      layoutParams = LinearLayout.LayoutParams(dp(20), dp(20))
    }

    val timer = TextView(context).apply {
      setTextSize(TypedValue.COMPLEX_UNIT_DIP, 10f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.CENTER
      includeFontPadding = false
      text = "00:00"
      val lp = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT
      )
      lp.topMargin = dp(1)
      layoutParams = lp
    }

    innerStack.addView(glyph)
    innerStack.addView(timer)
    bubble.addView(innerStack)
    attachBubbleTouchHandler(bubble)

    val strip = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(8), dp(6), dp(8), dp(6))
    }

    val scroller = HorizontalScrollView(context).apply {
      isHorizontalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      visibility = View.GONE
      elevation = dp(8).toFloat()
      addView(
        strip,
        FrameLayout.LayoutParams(
          FrameLayout.LayoutParams.WRAP_CONTENT,
          FrameLayout.LayoutParams.WRAP_CONTENT
        )
      )
    }

    val resume = createPillButton("恢复") {
      setExpanded(false)
      onAction("resume_focus")
    }
    val mute = createPillButton("闭麦") {
      resetAutoCollapse()
      onAction("toggle_mute")
    }
    val replay = createPillButton("重播") {
      resetAutoCollapse()
      if (currentState.hasLastReply) {
        onAction("replay")
      }
    }
    val openApp = createPillButton("回应用") {
      setExpanded(false)
      onAction("open_app")
    }
    val hangup = createPillButton("挂断") {
      setExpanded(false)
      onAction("hangup")
    }

    strip.addView(resume)
    strip.addView(mute)
    strip.addView(replay)
    strip.addView(openApp)
    strip.addView(hangup)

    bubbleFrame = bubble
    glyphView = glyph
    timerText = timer
    stripScroller = scroller
    actionStrip = strip
    resumeBtn = resume
    muteBtn = mute
    replayBtn = replay
    openAppBtn = openApp
    hangupBtn = hangup

    arrangeChildrenForEdge(container)
    return container
  }

  private fun createPillButton(label: String, onClick: () -> Unit): TextView {
    return TextView(context).apply {
      text = label
      setTextSize(TypedValue.COMPLEX_UNIT_DIP, 12f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      gravity = Gravity.CENTER
      setPadding(dp(9), dp(7), dp(9), dp(7))
      val lp = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT
      )
      lp.marginStart = dp(3)
      lp.marginEnd = dp(3)
      layoutParams = lp
      setOnClickListener { onClick() }
    }
  }

  private fun arrangeChildrenForEdge(container: LinearLayout) {
    val bubble = bubbleFrame ?: return
    val scroller = stripScroller ?: return
    container.removeAllViews()
    val stripLp = LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    )
    if (dockedEdge == "right") {
      stripLp.marginEnd = dp(8)
      scroller.layoutParams = stripLp
      container.addView(scroller)
      container.addView(bubble)
    } else {
      stripLp.marginStart = dp(8)
      scroller.layoutParams = stripLp
      container.addView(bubble)
      container.addView(scroller)
    }
  }

  private fun attachBubbleTouchHandler(bubble: View) {
    var downRawX = 0f
    var downRawY = 0f
    var startParamX = 0
    var startParamY = 0
    var dragging = false
    var pendingDown = false
    val cancelSlidePx = dp(QUICK_CANCEL_SLIDE_DP).toFloat()

    val longPressTask = Runnable {
      if (!attached || !pendingDown || dragging) return@Runnable
      if (expanded) {
        setExpanded(false)
      }
      quickHolding = true
      quickCancelling = false
      quickHoldStartedAtMs = System.currentTimeMillis()
      onQuickHoldChanged(true)
      bubble.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
      applyStateToViews(currentState)
      syncTimerTick()
      onAction("quick_hold_start")
    }

    bubble.setOnTouchListener { _, event ->
      val params = layoutParams ?: return@setOnTouchListener false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          snapAnimator?.cancel()
          handler.removeCallbacks(longPressTask)
          downRawX = event.rawX
          downRawY = event.rawY
          startParamX = params.x
          startParamY = params.y
          dragging = false
          isDragging = false
          quickHolding = false
          quickCancelling = false
          pendingDown = true
          handler.postDelayed(longPressTask, LONG_PRESS_MS)
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - downRawX
          val dy = event.rawY - downRawY
          if (quickHolding) {
            val nextCancel = dy <= -cancelSlidePx
            if (nextCancel != quickCancelling) {
              quickCancelling = nextCancel
              bubble.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
              applyStateToViews(currentState)
            }
            return@setOnTouchListener true
          }
          if (!dragging && (abs(dx) > touchSlop || abs(dy) > touchSlop)) {
            handler.removeCallbacks(longPressTask)
            pendingDown = false
            if (expanded) {
              setExpanded(false)
              startParamX = params.x
              startParamY = params.y
            }
            dragging = true
            isDragging = true
          }
          if (dragging) {
            val bounds = computeSafeBounds()
            params.x = (startParamX + dx).roundToInt().coerceIn(bounds.minX, bounds.maxX)
            params.y = (startParamY + dy).roundToInt().coerceIn(bounds.minY, bounds.maxY)
            safeUpdateLayout()
          }
          true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          handler.removeCallbacks(longPressTask)
          pendingDown = false
          if (quickHolding) {
            val elapsed = System.currentTimeMillis() - quickHoldStartedAtMs
            val cancelled =
              event.actionMasked == MotionEvent.ACTION_CANCEL ||
                quickCancelling ||
                elapsed < QUICK_MIN_RECORD_MS
            quickHolding = false
            quickCancelling = false
            quickHoldStartedAtMs = 0L
            onQuickHoldChanged(false)
            applyStateToViews(currentState)
            syncTimerTick()
            onAction(if (cancelled) "quick_hold_cancel" else "quick_hold_commit")
          } else if (dragging) {
            isDragging = false
            snapToNearestEdge()
          } else if (event.actionMasked == MotionEvent.ACTION_UP) {
            setExpanded(!expanded)
          }
          dragging = false
          isDragging = false
          true
        }
        else -> false
      }
    }
  }

  private fun setExpanded(next: Boolean) {
    val container = rootContainer ?: return
    val scroller = stripScroller ?: return
    if (expanded == next) return
    expanded = next
    handler.removeCallbacks(autoCollapseTask)

    arrangeChildrenForEdge(container)
    scroller.visibility = if (expanded) View.VISIBLE else View.GONE
    reclampAnchoredWindow()
    if (expanded) {
      resetAutoCollapse()
    }
  }

  /**
   * Measures actual view width/height (capping action-strip width inside HorizontalScrollView so
   * even 5 pills on 360dp screens never clip the bubble off the right edge) and clamps strictly
   * inside safe cutout/nav-bar horizontal bounds.
   */
  private fun reclampAnchoredWindow(knownWidth: Int = 0, knownHeight: Int = 0) {
    val container = rootContainer ?: return
    val params = layoutParams ?: return
    if (!attached || isDragging) return

    val baseBounds = computeSafeBounds()
    val bubblePx = dp(BUBBLE_SIZE_DP)
    val maxAvailW = max(bubblePx, baseBounds.safeRight - baseBounds.minX)

    val scroller = stripScroller
    val strip = actionStrip
    if (expanded && scroller != null && strip != null) {
      val maxStripW = max(dp(96), maxAvailW - bubblePx - dp(8))
      strip.measure(
        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
        View.MeasureSpec.makeMeasureSpec(baseBounds.screenHeight, View.MeasureSpec.AT_MOST)
      )
      val desiredStripW = min(strip.measuredWidth, maxStripW)
      val lp = scroller.layoutParams as? LinearLayout.LayoutParams
      if (lp != null && lp.width != desiredStripW) {
        lp.width = desiredStripW
        scroller.layoutParams = lp
      }
    }

    val actualW: Int
    val actualH: Int
    if (knownWidth > 0 && knownHeight > 0 && knownWidth <= maxAvailW) {
      actualW = knownWidth.coerceIn(bubblePx, maxAvailW)
      actualH = knownHeight.coerceAtLeast(bubblePx)
    } else {
      container.measure(
        View.MeasureSpec.makeMeasureSpec(maxAvailW, View.MeasureSpec.AT_MOST),
        View.MeasureSpec.makeMeasureSpec(baseBounds.screenHeight, View.MeasureSpec.AT_MOST)
      )
      actualW = max(container.measuredWidth, bubblePx).coerceAtMost(maxAvailW)
      actualH = max(container.measuredHeight, bubblePx)
    }

    val minX = baseBounds.minX
    val maxX = max(minX, baseBounds.safeRight - actualW)
    val targetX = if (dockedEdge == "left") minX else maxX

    val spanY = max(1, baseBounds.maxY - baseBounds.minY)
    val maxYForHeight = max(baseBounds.minY, baseBounds.maxY + bubblePx - actualH)
    val targetY = (baseBounds.minY + (spanY * savedYRatio)).roundToInt()
      .coerceIn(baseBounds.minY, maxYForHeight)

    if (params.x != targetX || params.y != targetY) {
      params.x = targetX
      params.y = targetY
      safeUpdateLayout()
    }
  }

  private fun resetAutoCollapse() {
    handler.removeCallbacks(autoCollapseTask)
    if (expanded) {
      handler.postDelayed(autoCollapseTask, AUTO_COLLAPSE_MS)
    }
  }

  private fun snapToNearestEdge() {
    val params = layoutParams ?: return
    val bounds = computeSafeBounds()
    val bubblePx = dp(BUBBLE_SIZE_DP)
    val centerX = params.x + bubblePx / 2
    val targetEdge = if (centerX < bounds.screenWidth / 2) "left" else "right"
    val targetX = if (targetEdge == "left") bounds.minX else bounds.maxX
    val clampedY = params.y.coerceIn(bounds.minY, bounds.maxY)
    params.y = clampedY

    dockedEdge = targetEdge
    val spanY = max(1, bounds.maxY - bounds.minY)
    savedYRatio = ((clampedY - bounds.minY).toFloat() / spanY.toFloat()).coerceIn(0f, 1f)
    prefs.edit().putString(KEY_EDGE, dockedEdge).putFloat(KEY_Y_RATIO, savedYRatio).apply()

    val startX = params.x
    if (startX == targetX) {
      safeUpdateLayout()
      return
    }
    snapAnimator?.cancel()
    snapAnimator = ValueAnimator.ofInt(startX, targetX).apply {
      duration = 220L
      interpolator = DecelerateInterpolator()
      addUpdateListener { anim ->
        val p = layoutParams ?: return@addUpdateListener
        p.x = anim.animatedValue as Int
        safeUpdateLayout()
      }
      start()
    }
  }

  private fun applyStateToViews(state: FloatingBubbleState) {
    val dark = isDarkMode()
    val cardBg = if (dark) Color.parseColor("#1C1C1E") else Color.parseColor("#FFFFFF")
    val pillBg = if (dark) Color.parseColor("#2C2C2E") else Color.parseColor("#F2F4F7")
    val borderColor = if (dark) Color.parseColor("#3A3A3C") else Color.parseColor("#E5E7EB")
    val textPrimary = if (dark) Color.parseColor("#F5F5F7") else Color.parseColor("#18181B")

    val green = if (dark) Color.parseColor("#1FAD66") else Color.parseColor("#07C160")
    val greenTint = if (dark) Color.parseColor("#132B1E") else Color.parseColor("#E8F8EF")
    val indigo = if (dark) Color.parseColor("#6C8CFF") else Color.parseColor("#4F6DF5")
    val mutedGray = Color.parseColor("#8E8E93")
    val amber = Color.parseColor("#F59E0B")
    val dangerRed = Color.parseColor("#FA5151")

    val isStandbyMode = state.mode == "standby"
    val isSpeaking = !quickHolding && state.phase == "speaking"
    val isThinking = !quickHolding && (state.phase == "sending" || state.phase == "waiting_reply")
    val isCapturing = quickHolding || state.phase == "capturing"
    val isPaused =
      state.focusPaused ||
        state.phase == "focus_paused" ||
        state.phase == "disconnected" ||
        state.phase == "error"
    val isStandbyIdle =
      isStandbyMode && !isCapturing && !isSpeaking && !isThinking && !isPaused && !state.muted

    val (ringColor, glyphKind) = when {
      quickHolding && quickCancelling ->
        dangerRed to BubbleGlyphView.Kind.PAUSED
      isCapturing ->
        green to BubbleGlyphView.Kind.SPEAKING
      isPaused ->
        amber to BubbleGlyphView.Kind.PAUSED
      state.muted || state.phase == "muted" ->
        mutedGray to BubbleGlyphView.Kind.MUTED
      isSpeaking ->
        indigo to BubbleGlyphView.Kind.SPEAKING
      isThinking ->
        indigo to BubbleGlyphView.Kind.THINKING
      isStandbyIdle ->
        green to BubbleGlyphView.Kind.STANDBY_MIC
      else ->
        green to BubbleGlyphView.Kind.LISTENING
    }

    val strokePx = dp(if (isCapturing || isStandbyIdle) 3 else 2)
    val bubbleFill = when {
      quickHolding && quickCancelling -> dangerRed
      isCapturing -> green
      isSpeaking -> indigo
      isStandbyIdle -> greenTint
      else -> cardBg
    }
    val onSolidFill = (quickHolding && quickCancelling) || isCapturing || isSpeaking
    val glyphTint = if (onSolidFill) Color.WHITE else ringColor
    bubbleFrame?.background = GradientDrawable().apply {
      shape = GradientDrawable.OVAL
      setColor(bubbleFill)
      setStroke(strokePx, if (onSolidFill) cardBg else ringColor)
    }

    glyphView?.configure(glyphKind, glyphTint, if (quickHolding) 0.75f else state.rmsLevel)
    timerText?.setTextColor(
      when {
        onSolidFill -> Color.WHITE
        isStandbyIdle -> green
        isThinking -> indigo
        else -> textPrimary
      }
    )
    updateTimerLabel()

    stripScroller?.background = GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(24).toFloat()
      setColor(cardBg)
      setStroke(dp(1), borderColor)
    }

    resumeBtn?.apply {
      visibility = if (state.focusPaused) View.VISIBLE else View.GONE
      background = pillDrawable(amber)
      setTextColor(Color.WHITE)
    }
    muteBtn?.apply {
      visibility = if (isStandbyMode) View.GONE else View.VISIBLE
      text = if (state.muted) "开麦" else "闭麦"
      background = pillDrawable(if (state.muted) textPrimary else pillBg)
      setTextColor(if (state.muted) cardBg else textPrimary)
    }
    replayBtn?.apply {
      background = pillDrawable(pillBg)
      setTextColor(textPrimary)
      alpha = if (state.hasLastReply) 1f else 0.42f
    }
    openAppBtn?.apply {
      background = pillDrawable(pillBg)
      setTextColor(textPrimary)
    }
    hangupBtn?.apply {
      text = if (isStandbyMode) "关闭" else "挂断"
      background = pillDrawable(dangerRed)
      setTextColor(Color.WHITE)
    }
  }

  private fun pillDrawable(fillColor: Int): GradientDrawable {
    return GradientDrawable().apply {
      shape = GradientDrawable.RECTANGLE
      cornerRadius = dp(16).toFloat()
      setColor(fillColor)
    }
  }

  private fun updateTimerLabel() {
    if (quickHolding) {
      if (quickCancelling) {
        timerText?.text = "松手取消"
      } else {
        val sec = max(0L, System.currentTimeMillis() - quickHoldStartedAtMs) / 1000.0
        timerText?.text = String.format(Locale.US, "%.1fs", sec)
      }
      return
    }
    if (currentState.phase == "speaking") {
      timerText?.text = "播报"
      return
    }
    if (currentState.phase == "sending" || currentState.phase == "waiting_reply") {
      timerText?.text = "思考"
      return
    }
    if (currentState.phase == "capturing") {
      timerText?.text = "录音"
      return
    }
    if (currentState.focusPaused) {
      timerText?.text = "暂停"
      return
    }
    if (currentState.phase == "disconnected") {
      timerText?.text = "重连"
      return
    }
    if (currentState.mode == "standby") {
      timerText?.text = "待命"
      return
    }
    if (currentState.muted) {
      timerText?.text = "静音"
      return
    }
    val started = currentState.callStartedAtMs
    val elapsedSec = if (started > 0L) {
      max(0L, (System.currentTimeMillis() - started) / 1000L)
    } else {
      0L
    }
    val mins = elapsedSec / 60L
    val secs = elapsedSec % 60L
    timerText?.text = String.format(Locale.US, "%02d:%02d", mins, secs)
  }

  private fun safeUpdateLayout() {
    val view = rootContainer ?: return
    val params = layoutParams ?: return
    if (!attached) return
    try {
      windowManager?.updateViewLayout(view, params)
    } catch (e: Exception) {
      onDiag("overlay.update.err", "${e.javaClass.simpleName}: ${e.message ?: "update_layout_failed"}")
    }
  }

  private fun isDarkMode(): Boolean {
    val mode = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    return mode == Configuration.UI_MODE_NIGHT_YES
  }

  private data class SafeBounds(
    val screenWidth: Int,
    val screenHeight: Int,
    val minX: Int,
    val maxX: Int,
    val safeRight: Int,
    val minY: Int,
    val maxY: Int
  )

  private fun computeSafeBounds(): SafeBounds {
    var screenW: Int
    var screenH: Int
    val leftInset: Int
    val rightInset: Int
    val topInset: Int
    val bottomInset: Int

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && windowManager != null) {
      val metrics = try {
        windowManager.currentWindowMetrics
      } catch (_: Exception) {
        null
      }
      if (metrics != null) {
        screenW = metrics.bounds.width()
        screenH = metrics.bounds.height()
        val insets = metrics.windowInsets.getInsetsIgnoringVisibility(
          WindowInsets.Type.statusBars() or
            WindowInsets.Type.navigationBars() or
            WindowInsets.Type.displayCutout()
        )
        leftInset = insets.left
        rightInset = insets.right
        topInset = insets.top
        bottomInset = insets.bottom
      } else {
        val dm = context.resources.displayMetrics
        screenW = dm.widthPixels
        screenH = dm.heightPixels
        leftInset = 0
        rightInset = 0
        topInset = readSystemDimenPx("status_bar_height", dp(28))
        bottomInset = readSystemDimenPx("navigation_bar_height", dp(42))
      }
    } else {
      val dm = context.resources.displayMetrics
      screenW = dm.widthPixels
      screenH = dm.heightPixels
      leftInset = 0
      rightInset = 0
      topInset = readSystemDimenPx("status_bar_height", dp(28))
      bottomInset = readSystemDimenPx("navigation_bar_height", dp(42))
    }

    if (screenW < 120 || screenH < 120) {
      val sysDm = Resources.getSystem().displayMetrics
      screenW = max(screenW, sysDm.widthPixels)
      screenH = max(screenH, sysDm.heightPixels)
    }

    val bubblePx = dp(BUBBLE_SIZE_DP)
    val marginPx = dp(EDGE_MARGIN_DP)
    val minX = leftInset + marginPx
    val safeRight = max(minX + bubblePx, screenW - rightInset - marginPx)
    val maxX = max(minX, safeRight - bubblePx)
    val minY = max(0, topInset + dp(TOP_EXTRA_MARGIN_DP))
    val maxY = max(minY, screenH - bottomInset - bubblePx - dp(BOTTOM_EXTRA_MARGIN_DP))
    return SafeBounds(screenW, screenH, minX, maxX, safeRight, minY, maxY)
  }

  private fun readSystemDimenPx(name: String, fallback: Int): Int {
    val id = context.resources.getIdentifier(name, "dimen", "android")
    return if (id > 0) context.resources.getDimensionPixelSize(id) else fallback
  }

  private fun dp(value: Int): Int = (value * density).roundToInt()
}

/** Crisp vector-drawn call glyph so the floating bubble looks sharp across all Chinese Android ROMs. */
private class BubbleGlyphView(context: Context) : View(context) {
  enum class Kind { LISTENING, STANDBY_MIC, MUTED, SPEAKING, THINKING, PAUSED }

  private var kind: Kind = Kind.LISTENING
  private var rmsLevel: Float = 0f

  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    color = Color.parseColor("#07C160")
  }
  private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    color = Color.parseColor("#07C160")
  }
  private val rect = RectF()

  fun configure(nextKind: Kind, color: Int, nextRms: Float) {
    kind = nextKind
    rmsLevel = nextRms.coerceIn(0f, 1f)
    fillPaint.color = color
    strokePaint.color = color
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 0f || h <= 0f) return
    val cx = w / 2f
    val cy = h / 2f
    strokePaint.strokeWidth = max(2f, w * 0.1f)

    when (kind) {
      Kind.LISTENING, Kind.STANDBY_MIC -> {
        // Crisp microphone capsule + arc + stand
        val capW = w * 0.28f
        val capH = h * 0.46f
        rect.set(cx - capW / 2f, h * 0.14f, cx + capW / 2f, h * 0.14f + capH)
        canvas.drawRoundRect(rect, capW / 2f, capW / 2f, fillPaint)
        val arcR = w * 0.26f
        rect.set(cx - arcR, h * 0.34f, cx + arcR, h * 0.72f)
        canvas.drawArc(rect, 0f, 180f, false, strokePaint)
        canvas.drawLine(cx, h * 0.72f, cx, h * 0.88f, strokePaint)
        canvas.drawLine(cx - w * 0.16f, h * 0.88f, cx + w * 0.16f, h * 0.88f, strokePaint)
      }
      Kind.MUTED -> {
        val capW = w * 0.28f
        val capH = h * 0.46f
        rect.set(cx - capW / 2f, h * 0.14f, cx + capW / 2f, h * 0.14f + capH)
        canvas.drawRoundRect(rect, capW / 2f, capW / 2f, fillPaint)
        canvas.drawLine(w * 0.18f, h * 0.18f, w * 0.82f, h * 0.82f, strokePaint)
      }
      Kind.SPEAKING -> {
        // Three crisp soundwave bars
        val barW = w * 0.14f
        val boost = 0.18f * rmsLevel
        val heights = floatArrayOf(0.42f + boost, 0.76f, 0.50f + boost)
        val xs = floatArrayOf(cx - w * 0.28f, cx, cx + w * 0.28f)
        for (i in heights.indices) {
          val bh = min(0.84f, heights[i]) * h
          rect.set(xs[i] - barW / 2f, cy - bh / 2f, xs[i] + barW / 2f, cy + bh / 2f)
          canvas.drawRoundRect(rect, barW / 2f, barW / 2f, fillPaint)
        }
      }
      Kind.THINKING -> {
        val r = w * 0.10f
        canvas.drawCircle(cx - w * 0.28f, cy, r, fillPaint)
        canvas.drawCircle(cx, cy, r, fillPaint)
        canvas.drawCircle(cx + w * 0.28f, cy, r, fillPaint)
      }
      Kind.PAUSED -> {
        val barW = w * 0.16f
        val barH = h * 0.58f
        rect.set(cx - w * 0.20f - barW / 2f, cy - barH / 2f, cx - w * 0.20f + barW / 2f, cy + barH / 2f)
        canvas.drawRoundRect(rect, barW / 2f, barW / 2f, fillPaint)
        rect.set(cx + w * 0.20f - barW / 2f, cy - barH / 2f, cx + w * 0.20f + barW / 2f, cy + barH / 2f)
        canvas.drawRoundRect(rect, barW / 2f, barW / 2f, fillPaint)
      }
    }
  }
}
