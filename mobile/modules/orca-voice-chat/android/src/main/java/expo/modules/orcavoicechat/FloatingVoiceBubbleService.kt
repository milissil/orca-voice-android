package expo.modules.orcavoicechat

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

internal data class FloatingBubbleState(
  val mode: String = "call",
  val phase: String = "listening",
  val muted: Boolean = false,
  val focusPaused: Boolean = false,
  val callStartedAtMs: Long = 0L,
  val botName: String = "助手",
  val statusHint: String = "持续聆听中",
  val hasLastReply: Boolean = false,
  val rmsLevel: Float = 0f
)

/** Thread-safe bridge between OrcaVoiceChatModule and FloatingVoiceBubbleService. */
internal object FloatingVoiceBubbleBridge {
  @Volatile
  var latestState: FloatingBubbleState = FloatingBubbleState()

  @Volatile
  var wantOverlayVisible: Boolean = false

  val isAppInBackground = AtomicBoolean(false)

  private val runningFlag = AtomicBoolean(false)
  private val overlayVisibleFlag = AtomicBoolean(false)
  private val mainHandler = Handler(Looper.getMainLooper())

  @Volatile
  var activeServiceRef: WeakReference<FloatingVoiceBubbleService>? = null

  @Volatile
  var onBubbleAction: ((String) -> Unit)? = null

  @Volatile
  var onServiceStateChanged: ((running: Boolean, overlayVisible: Boolean, error: String?) -> Unit)? = null

  @Volatile
  var onDiag: ((stage: String, detail: String) -> Unit)? = null

  fun emitDiag(stage: String, detail: String) {
    onDiag?.invoke(stage, detail)
  }

  fun postToActiveService(block: (FloatingVoiceBubbleService) -> Unit): Boolean {
    val svc = activeServiceRef?.get() ?: return false
    mainHandler.post { block(svc) }
    return true
  }

  val isRunning: Boolean
    get() = runningFlag.get()

  val isOverlayVisible: Boolean
    get() = overlayVisibleFlag.get()

  fun markServiceState(running: Boolean, overlayVisible: Boolean, error: String? = null) {
    runningFlag.set(running)
    overlayVisibleFlag.set(overlayVisible)
    onServiceStateChanged?.invoke(running, overlayVisible, error)
  }

  fun dispatchAction(action: String) {
    onBubbleAction?.invoke(action)
  }
}

/**
 * Android 14+ foreground service (`microphone|mediaPlayback`) keeping background voice calls alive
 * with a lightweight PARTIAL_WAKE_LOCK, persistent notification actions, and system floating bubble.
 */
class FloatingVoiceBubbleService : Service() {
  companion object {
    const val ACTION_START = "expo.modules.orcavoicechat.action.START_BG_CALL"
    const val ACTION_UPDATE = "expo.modules.orcavoicechat.action.UPDATE_BG_CALL"
    const val ACTION_SET_OVERLAY = "expo.modules.orcavoicechat.action.SET_OVERLAY"
    const val ACTION_TOGGLE_MUTE = "expo.modules.orcavoicechat.action.TOGGLE_MUTE"
    const val ACTION_HANGUP = "expo.modules.orcavoicechat.action.HANGUP"
    const val ACTION_STOP = "expo.modules.orcavoicechat.action.STOP_BG_CALL"

    const val EXTRA_SHOW_OVERLAY = "show_overlay"

    private const val CHANNEL_ID = "orca_voice_call_channel"
    private const val CHANNEL_NAME = "语音通话悬浮窗"
    private const val NOTIFICATION_ID = 49102
    private const val WAKE_LOCK_TAG = "orca:voice_call_wakelock"
    private const val WAKE_LOCK_MAX_MS = 4L * 60L * 60L * 1000L

    internal fun start(context: Context, initialState: FloatingBubbleState, showOverlay: Boolean): String? {
      FloatingVoiceBubbleBridge.latestState = initialState
      // Never let a stale JS showOverlay=false overwrite an already-backgrounded app state.
      val effectiveShowOverlay = showOverlay || FloatingVoiceBubbleBridge.isAppInBackground.get()
      FloatingVoiceBubbleBridge.wantOverlayVisible = effectiveShowOverlay
      FloatingVoiceBubbleBridge.emitDiag(
        "svc.start.req",
        "mode=${initialState.mode} phase=${initialState.phase} show=$effectiveShowOverlay bg=${FloatingVoiceBubbleBridge.isAppInBackground.get()}"
      )
      val intent = Intent(context, FloatingVoiceBubbleService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_SHOW_OVERLAY, effectiveShowOverlay)
      }
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
        null
      } catch (e: Exception) {
        val msg = "${e.javaClass.simpleName}: ${e.message ?: "start_fgs_failed"}"
        FloatingVoiceBubbleBridge.emitDiag("svc.start.err", msg)
        FloatingVoiceBubbleBridge.markServiceState(false, false, msg)
        msg
      }
    }

    internal fun updateState(context: Context, nextState: FloatingBubbleState) {
      FloatingVoiceBubbleBridge.latestState = nextState
      if (FloatingVoiceBubbleBridge.postToActiveService { it.applyLatestStateInProcess() }) {
        return
      }
      if (!FloatingVoiceBubbleBridge.isRunning) return
      val intent = Intent(context, FloatingVoiceBubbleService::class.java).apply {
        action = ACTION_UPDATE
      }
      try {
        context.startService(intent)
      } catch (e: Exception) {
        FloatingVoiceBubbleBridge.emitDiag(
          "svc.update.err",
          "${e.javaClass.simpleName}: ${e.message ?: "update_failed"}"
        )
      }
    }

    internal fun setOverlayVisibility(context: Context, visible: Boolean) {
      // Unconditionally record desired visibility so a service still starting up sees the latest foreground/background state.
      FloatingVoiceBubbleBridge.wantOverlayVisible = visible
      if (FloatingVoiceBubbleBridge.postToActiveService { it.applyOverlayVisibilityInProcess(visible) }) {
        return
      }
      if (!FloatingVoiceBubbleBridge.isRunning) {
        return
      }
      FloatingVoiceBubbleBridge.emitDiag("overlay.set.defer", "visible=$visible noActiveRef=true")
      val intent = Intent(context, FloatingVoiceBubbleService::class.java).apply {
        action = ACTION_SET_OVERLAY
        putExtra(EXTRA_SHOW_OVERLAY, visible)
      }
      try {
        context.startService(intent)
      } catch (e: Exception) {
        FloatingVoiceBubbleBridge.emitDiag(
          "overlay.set.err",
          "${e.javaClass.simpleName}: ${e.message ?: "set_overlay_failed"}"
        )
      }
    }

    internal fun stop(context: Context) {
      FloatingVoiceBubbleBridge.wantOverlayVisible = false
      try {
        context.stopService(Intent(context, FloatingVoiceBubbleService::class.java))
      } catch (e: Exception) {
        FloatingVoiceBubbleBridge.emitDiag(
          "svc.stop.err",
          "${e.javaClass.simpleName}: ${e.message ?: "stop_failed"}"
        )
      }
    }
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var bubbleView: FloatingVoiceBubbleView? = null
  private var foregroundStarted = false
  private var quickHoldActive = false
  private var lastNotificationSummary: String = ""

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    FloatingVoiceBubbleBridge.activeServiceRef = WeakReference(this)
    ensureNotificationChannel()
  }

  internal fun applyLatestStateInProcess() {
    if (!foregroundStarted) return
    val state = FloatingVoiceBubbleBridge.latestState
    syncWakeLockForState(state)
    refreshNotificationIfChanged(state)
    bubbleView?.update(state)
  }

  internal fun applyOverlayVisibilityInProcess(visible: Boolean) {
    if (!foregroundStarted) {
      FloatingVoiceBubbleBridge.emitDiag("overlay.wait.fg", "visible=$visible")
      return
    }
    syncOverlayVisibility(visible)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action ?: ACTION_START
    val state = FloatingVoiceBubbleBridge.latestState
    FloatingVoiceBubbleBridge.emitDiag(
      "svc.start.cmd",
      "action=${action.substringAfterLast('.')} fg=$foregroundStarted mode=${state.mode} phase=${state.phase} wantOverlay=${FloatingVoiceBubbleBridge.wantOverlayVisible}"
    )
    when (action) {
      ACTION_STOP -> {
        stopAndCleanup()
        return START_NOT_STICKY
      }
      ACTION_HANGUP -> {
        FloatingVoiceBubbleBridge.dispatchAction("hangup")
        stopAndCleanup()
        return START_NOT_STICKY
      }
      ACTION_TOGGLE_MUTE -> {
        FloatingVoiceBubbleBridge.dispatchAction("toggle_mute")
        return START_NOT_STICKY
      }
      ACTION_UPDATE -> {
        if (!foregroundStarted) {
          if (!enterForeground(state)) {
            stopAndCleanup()
            return START_NOT_STICKY
          }
        }
        applyLatestStateInProcess()
        return START_NOT_STICKY
      }
      ACTION_SET_OVERLAY -> {
        if (!foregroundStarted) {
          if (!enterForeground(state)) {
            stopAndCleanup()
            return START_NOT_STICKY
          }
        }
        syncOverlayVisibility(FloatingVoiceBubbleBridge.wantOverlayVisible)
        return START_NOT_STICKY
      }
      else -> {
        if (!enterForeground(state)) {
          stopAndCleanup()
          return START_NOT_STICKY
        }
        syncWakeLockForState(state)
        syncOverlayVisibility(FloatingVoiceBubbleBridge.wantOverlayVisible)
        return START_NOT_STICKY
      }
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    bubbleView?.onConfigurationChanged()
  }

  override fun onDestroy() {
    cleanupResources(emitStopped = true)
    super.onDestroy()
  }

  private fun enterForeground(state: FloatingBubbleState): Boolean {
    return try {
      val notification = buildNotification(state)
      var startedTypes = "legacy"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        try {
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
              ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
          )
          startedTypes = "mic+media"
        } catch (se: SecurityException) {
          // Safe fallback if Android 14+ blocks microphone FGS during a rapid foreground->background race.
          FloatingVoiceBubbleBridge.emitDiag(
            "svc.fg.fallback",
            "SecurityException: ${se.message ?: "mic_fgs_blocked"}"
          )
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
          )
          startedTypes = "media_only"
        }
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        )
        startedTypes = "media_q"
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      foregroundStarted = true
      lastNotificationSummary = notificationSummaryKey(state)
      FloatingVoiceBubbleBridge.emitDiag(
        "svc.fg.ok",
        "types=$startedTypes mode=${state.mode} icon=${resolveSmallIconRes()}"
      )
      FloatingVoiceBubbleBridge.markServiceState(true, bubbleView?.isAttached == true)
      true
    } catch (e: Exception) {
      val err = "${e.javaClass.simpleName}: ${e.message ?: "start_foreground_denied"}"
      FloatingVoiceBubbleBridge.emitDiag("svc.fg.err", err)
      FloatingVoiceBubbleBridge.markServiceState(false, false, err)
      false
    }
  }

  private fun syncOverlayVisibility(visible: Boolean) {
    if (!visible) {
      val wasAttached = bubbleView?.isAttached == true
      bubbleView?.detach()
      bubbleView = null
      if (wasAttached) {
        FloatingVoiceBubbleBridge.emitDiag("overlay.hide", "reason=foreground_or_hidden")
      }
      FloatingVoiceBubbleBridge.markServiceState(foregroundStarted, false)
      return
    }
    if (!canDrawOverlaysSafe()) {
      FloatingVoiceBubbleBridge.emitDiag("overlay.show.skip", "canDraw=false")
      bubbleView?.detach()
      bubbleView = null
      FloatingVoiceBubbleBridge.markServiceState(foregroundStarted, false)
      return
    }
    val view = bubbleView ?: try {
      FloatingVoiceBubbleView(
        serviceContext = this,
        onAction = { action -> handleBubbleAction(action) },
        onDiag = { stage, detail -> FloatingVoiceBubbleBridge.emitDiag(stage, detail) },
        onQuickHoldChanged = { active ->
          quickHoldActive = active
          syncWakeLockForState(FloatingVoiceBubbleBridge.latestState)
        }
      ).also { bubbleView = it }
    } catch (e: Throwable) {
      val err = "${e.javaClass.simpleName}: ${e.message ?: "overlay_view_init_failed"}"
      FloatingVoiceBubbleBridge.emitDiag("overlay.init.err", err)
      FloatingVoiceBubbleBridge.markServiceState(foregroundStarted, false, err)
      return
    }

    val attachErr = view.attach(FloatingVoiceBubbleBridge.latestState)
    FloatingVoiceBubbleBridge.markServiceState(foregroundStarted, attachErr == null, attachErr)
  }

  private fun handleBubbleAction(action: String) {
    when (action) {
      "open_app" -> {
        bringAppToForeground()
        FloatingVoiceBubbleBridge.dispatchAction("open_app")
      }
      "hangup" -> {
        FloatingVoiceBubbleBridge.dispatchAction("hangup")
        stopAndCleanup()
      }
      else -> {
        FloatingVoiceBubbleBridge.dispatchAction(action)
      }
    }
  }

  private fun bringAppToForeground() {
    try {
      val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP or
            Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
        )
      }
      if (launchIntent != null) {
        startActivity(launchIntent)
      }
    } catch (_: Exception) {
    }
  }

  private fun stopAndCleanup() {
    cleanupResources(emitStopped = foregroundStarted)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Exception) {
    }
    stopSelf()
  }

  private fun cleanupResources(emitStopped: Boolean) {
    if (FloatingVoiceBubbleBridge.activeServiceRef?.get() === this) {
      FloatingVoiceBubbleBridge.activeServiceRef = null
    }
    bubbleView?.detach()
    bubbleView = null
    quickHoldActive = false
    releaseWakeLock()
    val wasRunning = foregroundStarted
    foregroundStarted = false
    if (emitStopped || wasRunning) {
      FloatingVoiceBubbleBridge.markServiceState(false, false)
    }
  }

  /**
   * Hold PARTIAL_WAKE_LOCK strictly on demand: never hold during idle manual/ptt standby so
   * the CPU can sleep cleanly when the user is not in a live hands-free call or recording/TTS turn.
   */
  private fun syncWakeLockForState(state: FloatingBubbleState) {
    val shouldHold =
      quickHoldActive ||
        state.mode == "call" ||
        state.phase == "capturing" ||
        state.phase == "sending" ||
        state.phase == "waiting_reply" ||
        state.phase == "speaking"
    if (shouldHold) {
      acquireWakeLock()
    } else {
      releaseWakeLock()
    }
  }

  private fun acquireWakeLock() {
    try {
      if (wakeLock?.isHeld == true) return
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
        setReferenceCounted(false)
      }
      lock.acquire(WAKE_LOCK_MAX_MS)
      wakeLock = lock
      FloatingVoiceBubbleBridge.emitDiag(
        "svc.wakelock",
        "acquired mode=${FloatingVoiceBubbleBridge.latestState.mode} phase=${FloatingVoiceBubbleBridge.latestState.phase}"
      )
    } catch (e: Exception) {
      FloatingVoiceBubbleBridge.emitDiag("svc.wakelock.err", e.message ?: "acquire_failed")
    }
  }

  private fun releaseWakeLock() {
    try {
      if (wakeLock?.isHeld == true) {
        wakeLock?.release()
        FloatingVoiceBubbleBridge.emitDiag("svc.wakelock", "released")
      }
    } catch (_: Exception) {
    } finally {
      wakeLock = null
    }
  }

  private fun canDrawOverlaysSafe(): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Settings.canDrawOverlays(this)
      } else {
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    try {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      val existing = manager.getNotificationChannel(CHANNEL_ID)
      if (existing != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        CHANNEL_NAME,
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "保持切后台语音通话持续收音与播报"
        setShowBadge(false)
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      }
      manager.createNotificationChannel(channel)
    } catch (_: Exception) {
    }
  }

  private fun notificationSummaryKey(state: FloatingBubbleState): String {
    return "${state.mode}|${state.botName}|${state.phase}|${state.muted}|${state.focusPaused}|${state.statusHint}"
  }

  private fun refreshNotificationIfChanged(state: FloatingBubbleState) {
    val key = notificationSummaryKey(state)
    if (key == lastNotificationSummary) return
    lastNotificationSummary = key
    try {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      manager.notify(NOTIFICATION_ID, buildNotification(state))
    } catch (e: Exception) {
      FloatingVoiceBubbleBridge.emitDiag(
        "svc.notif.err",
        "${e.javaClass.simpleName}: ${e.message ?: "notify_failed"}"
      )
    }
  }

  private fun buildNotification(state: FloatingBubbleState): Notification {
    val openIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_SINGLE_TOP or
          Intent.FLAG_ACTIVITY_CLEAR_TOP
      )
    } ?: Intent()

    val immutableFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      PendingIntent.FLAG_IMMUTABLE
    } else {
      0
    }

    val contentPi = PendingIntent.getActivity(
      this,
      100,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or immutableFlag
    )

    val muteIntent = Intent(this, FloatingVoiceBubbleService::class.java).apply {
      action = ACTION_TOGGLE_MUTE
    }
    val mutePi = PendingIntent.getService(
      this,
      101,
      muteIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or immutableFlag
    )

    val hangupIntent = Intent(this, FloatingVoiceBubbleService::class.java).apply {
      action = ACTION_HANGUP
    }
    val hangupPi = PendingIntent.getService(
      this,
      102,
      hangupIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or immutableFlag
    )

    val bot = state.botName.ifBlank { "助手" }
    val isStandby = state.mode == "standby"
    val title = if (isStandby) {
      "$bot · 发语音后台待命"
    } else {
      "$bot · 免提语音通话中"
    }
    val body = if (isStandby) {
      when {
        state.phase == "capturing" -> "正在录音 · 松开发送"
        state.phase == "speaking" -> "正在播报回复 · 点击返回"
        state.phase == "sending" || state.phase == "waiting_reply" -> "正在等待回复 · 点击返回"
        state.focusPaused -> "其他应用占用音频 · 点击恢复"
        else -> state.statusHint.ifBlank { "桌面悬浮球待命中 · 长按浮球说话" }
      }
    } else {
      when {
        state.focusPaused -> "其他应用占用音频 · 点击恢复"
        state.muted -> "已静音 · 点击返回 Orca"
        state.phase == "speaking" -> "正在播报回复 · 点击返回"
        state.phase == "sending" || state.phase == "waiting_reply" -> "正在等待回复 · 点击返回"
        else -> "${state.statusHint.ifBlank { "后台持续聆听中" }} · 点击返回"
      }
    }

    val smallIconRes = resolveSmallIconRes()
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }

    val nullIcon: Icon? = null
    builder
      .setSmallIcon(smallIconRes)
      .setContentTitle(title)
      .setContentText(body)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(if (isStandby) Notification.CATEGORY_SERVICE else Notification.CATEGORY_CALL)
      .setContentIntent(contentPi)

    if (isStandby) {
      builder.addAction(
        Notification.Action.Builder(nullIcon, "关闭", hangupPi).build()
      )
    } else {
      val muteLabel = if (state.muted) "开麦" else "静音"
      builder
        .addAction(
          Notification.Action.Builder(nullIcon, muteLabel, mutePi).build()
        )
        .addAction(
          Notification.Action.Builder(nullIcon, "挂断", hangupPi).build()
        )
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }

    return builder.build()
  }

  private fun resolveSmallIconRes(): Int {
    return try {
      val notifIcon = resources.getIdentifier("notification_icon", "drawable", packageName)
      if (notifIcon != 0) notifIcon
      else if (applicationInfo.icon != 0) applicationInfo.icon
      else android.R.drawable.ic_btn_speak_now
    } catch (_: Exception) {
      android.R.drawable.ic_btn_speak_now
    }
  }
}
