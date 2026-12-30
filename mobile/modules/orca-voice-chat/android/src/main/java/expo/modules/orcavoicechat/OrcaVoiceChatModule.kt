package expo.modules.orcavoicechat

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicBoolean

class OrcaVoiceChatModule : Module() {
  private val controllerLock = Any()

  @Volatile
  private var cachedAppContext: Context? = null

  private val appCtx: Context?
    get() = appContext.reactContext?.applicationContext ?: cachedAppContext

  private val activityForeground = AtomicBoolean(true)
  private val startedActivityIds = HashSet<Int>()
  private var lifecycleCallbacks: Application.ActivityLifecycleCallbacks? = null

  private fun safeSendEvent(name: String, body: Map<String, Any?> = emptyMap()) {
    try {
      sendEvent(name, body)
    } catch (_: Throwable) {
    }
  }

  private var sttController: SpeechRecognizerController? = null
  private var audioRecorder: VoiceAudioRecorder? = null
  private var audioCacheStore: VoiceAudioCacheStore? = null
  private var edgeTtsClient: EdgeTtsSocketClient? = null
  private var focusController: VoiceAudioFocusController? = null
  private var audioPlayer: VoiceAudioPlayer? = null
  private var systemTts: SystemTtsController? = null
  private var webViewBridge: WebViewVoiceBridge? = null

  private fun getAudioCacheStore(): VoiceAudioCacheStore? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    audioCacheStore ?: VoiceAudioCacheStore(ctx).also { audioCacheStore = it }
  }

  private fun handleAppBackgroundChange(inBackground: Boolean, source: String) {
    activityForeground.set(!inBackground)
    FloatingVoiceBubbleBridge.isAppInBackground.set(inBackground)
    FloatingVoiceBubbleBridge.wantOverlayVisible = inBackground
    if (FloatingVoiceBubbleBridge.isRunning) {
      FloatingVoiceBubbleBridge.emitDiag(
        if (inBackground) "app.bg" else "app.fg",
        "source=$source running=true wantOverlay=$inBackground"
      )
    }
    val ctx = appCtx
    if (ctx != null) {
      FloatingVoiceBubbleService.setOverlayVisibility(ctx, inBackground)
    }
  }

  private fun getWebViewBridge(): WebViewVoiceBridge = synchronized(controllerLock) {
    webViewBridge ?: WebViewVoiceBridge { eventName, body ->
      safeSendEvent(eventName, body)
    }.also { webViewBridge = it }
  }

  private fun getFocusController(): VoiceAudioFocusController? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    focusController ?: VoiceAudioFocusController(ctx) { state, reason ->
      safeSendEvent("onAudioFocusChanged", mapOf("state" to state, "reason" to reason))
      if (state == "loss" || state == "loss_transient") {
        safeSendEvent("onAudioFocusLost", mapOf("reason" to reason))
      }
    }.also { focusController = it }
  }

  private fun getStt(): SpeechRecognizerController? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    sttController ?: SpeechRecognizerController(ctx) { eventName, body ->
      safeSendEvent(eventName, body)
    }.also { sttController = it }
  }

  private fun getAudioRecorder(): VoiceAudioRecorder? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    audioRecorder ?: VoiceAudioRecorder(ctx) { eventName, body ->
      safeSendEvent(eventName, body)
    }.also { audioRecorder = it }
  }

  private fun getEdgeTts(): EdgeTtsSocketClient? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    edgeTtsClient ?: EdgeTtsSocketClient(ctx).also { edgeTtsClient = it }
  }

  private fun getAudioPlayer(): VoiceAudioPlayer? = synchronized(controllerLock) {
    val focus = getFocusController() ?: return null
    audioPlayer ?: VoiceAudioPlayer(focus).also { audioPlayer = it }
  }

  private fun getSystemTts(): SystemTtsController? = synchronized(controllerLock) {
    val ctx = appCtx ?: return null
    systemTts ?: SystemTtsController(ctx, getFocusController()).also { systemTts = it }
  }

  private fun isActivityInForegroundNow(): Boolean {
    val activity = appContext.currentActivity
    return activityForeground.get() &&
      activity != null &&
      !activity.isFinishing &&
      !activity.isDestroyed
  }

  private fun hasPermission(ctx: Context, permission: String): Boolean {
    return ContextCompat.checkSelfPermission(ctx, permission) == PackageManager.PERMISSION_GRANTED
  }

  private fun canDrawOverlays(ctx: Context): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Settings.canDrawOverlays(ctx)
      } else {
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun areNotificationsGranted(ctx: Context): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        hasPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
      } else {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && nm != null) {
          nm.areNotificationsEnabled()
        } else {
          true
        }
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun isIgnoringBatteryOptimizations(ctx: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
    val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    return try {
      pm.isIgnoringBatteryOptimizations(ctx.packageName)
    } catch (_: Exception) {
      false
    }
  }

  private fun startSettingsIntent(intents: List<Intent>): Boolean {
    val ctx = appContext.currentActivity ?: appCtx ?: return false
    for (intent in intents) {
      try {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(intent)
        return true
      } catch (_: Exception) {
      }
    }
    return false
  }

  private fun parseBubbleState(options: Map<String, Any?>, fallback: FloatingBubbleState): FloatingBubbleState {
    val rawMode = (options["mode"] as? String)?.trim()
    val mode = when (rawMode) {
      "call", "standby" -> rawMode
      else -> fallback.mode
    }
    return FloatingBubbleState(
      mode = mode,
      phase = (options["phase"] as? String)?.ifBlank { fallback.phase } ?: fallback.phase,
      muted = (options["muted"] as? Boolean) ?: fallback.muted,
      focusPaused = (options["focusPaused"] as? Boolean) ?: fallback.focusPaused,
      callStartedAtMs = (options["callStartedAtMs"] as? Number)?.toLong() ?: fallback.callStartedAtMs,
      botName = (options["botName"] as? String)?.ifBlank { fallback.botName } ?: fallback.botName,
      statusHint = (options["statusHint"] as? String)?.ifBlank { fallback.statusHint } ?: fallback.statusHint,
      hasLastReply = (options["hasLastReply"] as? Boolean) ?: fallback.hasLastReply,
      rmsLevel = (options["rmsLevel"] as? Number)?.toFloat()?.coerceIn(0f, 1f) ?: fallback.rmsLevel
    )
  }

  override fun definition() = ModuleDefinition {
    Name("OrcaVoiceChat")

    Events(
      "onSttReady",
      "onSttBeginSpeech",
      "onSttEndSpeech",
      "onSttRms",
      "onSttPartial",
      "onSttFinal",
      "onSttError",
      "onRecorderLevel",
      "onRecorderMaxDuration",
      "onRecorderError",
      "onAudioFocusLost",
      "onAudioFocusChanged",
      "onFloatingBubbleAction",
      "onBackgroundServiceState",
      "onBackgroundServiceDiag",
      "onWebMessageSpeakRequest",
      "onWebAudioBubbleToggle"
    )

    OnCreate {
      cachedAppContext = try {
        appContext.reactContext?.applicationContext
      } catch (_: Throwable) {
        null
      }
      FloatingVoiceBubbleBridge.onBubbleAction = { action ->
        safeSendEvent("onFloatingBubbleAction", mapOf("action" to action))
      }
      FloatingVoiceBubbleBridge.onServiceStateChanged = { running, overlayVisible, error ->
        safeSendEvent(
          "onBackgroundServiceState",
          mapOf(
            "running" to running,
            "overlayVisible" to overlayVisible,
            "error" to error
          )
        )
      }
      FloatingVoiceBubbleBridge.onDiag = { stage, detail ->
        safeSendEvent(
          "onBackgroundServiceDiag",
          mapOf("stage" to stage, "detail" to detail)
        )
      }
      try {
        val app = cachedAppContext as? Application
        if (app != null && lifecycleCallbacks == null) {
          appContext.currentActivity?.let { cur ->
            synchronized(startedActivityIds) {
              startedActivityIds.add(System.identityHashCode(cur))
            }
          }
          val callbacks = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityStarted(activity: Activity) {
              val becameForeground = synchronized(startedActivityIds) {
                val wasEmpty = startedActivityIds.isEmpty()
                startedActivityIds.add(System.identityHashCode(activity))
                wasEmpty
              }
              if (becameForeground || FloatingVoiceBubbleBridge.isAppInBackground.get()) {
                handleAppBackgroundChange(false, "lifecycle")
              }
            }
            override fun onActivityResumed(activity: Activity) {
              synchronized(startedActivityIds) {
                startedActivityIds.add(System.identityHashCode(activity))
              }
              if (FloatingVoiceBubbleBridge.isAppInBackground.get()) {
                handleAppBackgroundChange(false, "lifecycle_resume")
              }
            }
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {
              val becameBackground = synchronized(startedActivityIds) {
                startedActivityIds.remove(System.identityHashCode(activity))
                startedActivityIds.isEmpty()
              }
              if (becameBackground && !activity.isChangingConfigurations) {
                handleAppBackgroundChange(true, "lifecycle")
              }
            }
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {
              synchronized(startedActivityIds) {
                startedActivityIds.remove(System.identityHashCode(activity))
              }
            }
          }
          lifecycleCallbacks = callbacks
          app.registerActivityLifecycleCallbacks(callbacks)
        }
      } catch (_: Throwable) {
      }
    }

    OnActivityEntersForeground {
      handleAppBackgroundChange(false, "expo")
    }

    OnActivityEntersBackground {
      handleAppBackgroundChange(true, "expo")
    }

    Function("isSttAvailable") {
      getStt()?.isAvailable() ?: false
    }

    AsyncFunction("getMicrophonePermissionAsync") { promise: Promise ->
      Permissions.getPermissionsWithPermissionsManager(
        appContext.permissions,
        promise,
        Manifest.permission.RECORD_AUDIO
      )
    }

    AsyncFunction("requestMicrophonePermissionAsync") { promise: Promise ->
      val permissionsManager = appContext.permissions
      if (permissionsManager?.hasGrantedPermissions(Manifest.permission.RECORD_AUDIO) == true) {
        Permissions.getPermissionsWithPermissionsManager(
          permissionsManager,
          promise,
          Manifest.permission.RECORD_AUDIO
        )
      } else {
        Permissions.askForPermissionsWithPermissionsManager(
          permissionsManager,
          promise,
          Manifest.permission.RECORD_AUDIO
        )
      }
    }

    AsyncFunction("getBackgroundCallPermissionsAsync") { promise: Promise ->
      val ctx = appCtx
      if (ctx == null) {
        promise.resolve(
          mapOf(
            "recordAudioGranted" to false,
            "overlayGranted" to false,
            "notificationsGranted" to false,
            "batteryOptimizationIgnored" to false,
            "androidApiLevel" to Build.VERSION.SDK_INT
          )
        )
        return@AsyncFunction
      }
      promise.resolve(
        mapOf(
          "recordAudioGranted" to hasPermission(ctx, Manifest.permission.RECORD_AUDIO),
          "overlayGranted" to canDrawOverlays(ctx),
          "notificationsGranted" to areNotificationsGranted(ctx),
          "batteryOptimizationIgnored" to isIgnoringBatteryOptimizations(ctx),
          "androidApiLevel" to Build.VERSION.SDK_INT
        )
      )
    }

    AsyncFunction("requestNotificationPermissionAsync") { promise: Promise ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        val ctx = appCtx
        val granted = ctx?.let { areNotificationsGranted(it) } ?: true
        promise.resolve(
          mapOf(
            "granted" to granted,
            "canAskAgain" to !granted,
            "status" to if (granted) "granted" else "denied"
          )
        )
        return@AsyncFunction
      }
      val permissionsManager = appContext.permissions
      if (permissionsManager?.hasGrantedPermissions(Manifest.permission.POST_NOTIFICATIONS) == true) {
        Permissions.getPermissionsWithPermissionsManager(
          permissionsManager,
          promise,
          Manifest.permission.POST_NOTIFICATIONS
        )
      } else {
        Permissions.askForPermissionsWithPermissionsManager(
          permissionsManager,
          promise,
          Manifest.permission.POST_NOTIFICATIONS
        )
      }
    }

    Function("openOverlayPermissionSettings") {
      val ctx = appCtx ?: return@Function false
      val pkgUri = Uri.parse("package:${ctx.packageName}")
      val intents = mutableListOf<Intent>()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        intents.add(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkgUri))
        intents.add(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
      }
      intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri))
      startSettingsIntent(intents)
    }

    Function("openNotificationSettings") {
      val ctx = appCtx ?: return@Function false
      val pkgUri = Uri.parse("package:${ctx.packageName}")
      val intents = mutableListOf<Intent>()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        intents.add(
          Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
          }
        )
      }
      intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri))
      startSettingsIntent(intents)
    }

    Function("openAppDetailsSettings") {
      val ctx = appCtx ?: return@Function false
      val pkgUri = Uri.parse("package:${ctx.packageName}")
      startSettingsIntent(listOf(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri)))
    }

    @SuppressLint("BatteryLife")
    Function("requestIgnoreBatteryOptimizations") {
      val ctx = appCtx ?: return@Function false
      val pkgUri = Uri.parse("package:${ctx.packageName}")
      val intents = mutableListOf<Intent>()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        intents.add(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkgUri))
        intents.add(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
      }
      intents.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri))
      startSettingsIntent(intents)
    }

    AsyncFunction("startBackgroundCallService") { options: Map<String, Any?>, promise: Promise ->
      val ctx = appCtx
      if (ctx == null) {
        promise.resolve(mapOf("started" to false, "overlayGranted" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      if (!hasPermission(ctx, Manifest.permission.RECORD_AUDIO)) {
        promise.resolve(
          mapOf(
            "started" to false,
            "overlayGranted" to canDrawOverlays(ctx),
            "error" to "missing_record_audio"
          )
        )
        return@AsyncFunction
      }
      // Android 14+ forbids starting a microphone foreground service while the app is backgrounded.
      if (!FloatingVoiceBubbleBridge.isRunning && !isActivityInForegroundNow()) {
        promise.resolve(
          mapOf(
            "started" to false,
            "overlayGranted" to canDrawOverlays(ctx),
            "error" to "not_in_foreground"
          )
        )
        return@AsyncFunction
      }

      val initialState = parseBubbleState(options, FloatingVoiceBubbleBridge.latestState)
      val showOverlay = (options["showOverlay"] as? Boolean) ?: !isActivityInForegroundNow()
      val err = FloatingVoiceBubbleService.start(ctx, initialState, showOverlay)
      if (err != null) {
        promise.resolve(
          mapOf(
            "started" to false,
            "overlayGranted" to canDrawOverlays(ctx),
            "error" to err
          )
        )
        return@AsyncFunction
      }
      if (initialState.mode == "call") {
        getFocusController()?.acquireCallFocus()
      } else {
        focusController?.releaseCallFocus()
      }
      promise.resolve(
        mapOf(
          "started" to true,
          "overlayGranted" to canDrawOverlays(ctx),
          "error" to null
        )
      )
    }

    Function("updateBackgroundCallService") { options: Map<String, Any?> ->
      val ctx = appCtx ?: return@Function
      val prevMode = FloatingVoiceBubbleBridge.latestState.mode
      val next = parseBubbleState(options, FloatingVoiceBubbleBridge.latestState)
      if (next.mode != prevMode) {
        if (next.mode == "call") {
          getFocusController()?.acquireCallFocus()
        } else {
          focusController?.releaseCallFocus()
        }
      }
      FloatingVoiceBubbleService.updateState(ctx, next)
    }

    Function("setAppBackgrounded") { inBackground: Boolean ->
      handleAppBackgroundChange(inBackground, "js")
    }

    Function("stopBackgroundCallService") {
      focusController?.releaseCallFocus()
      appCtx?.let { FloatingVoiceBubbleService.stop(it) }
    }

    Function("isBackgroundCallServiceRunning") {
      FloatingVoiceBubbleBridge.isRunning
    }

    Function("reacquireCallAudioFocus") {
      getFocusController()?.acquireCallFocus(force = true) ?: false
    }

    Function("moveAppToBackground") {
      val activity = appContext.currentActivity ?: return@Function false
      try {
        activity.moveTaskToBack(true)
      } catch (_: Exception) {
        false
      }
    }

    AsyncFunction("installWebViewMessageVoiceBridge") { script: String, promise: Promise ->
      if (script.isBlank()) {
        promise.resolve(mapOf("installed" to false, "webViewCount" to 0))
        return@AsyncFunction
      }
      getWebViewBridge().install(appContext.currentActivity, script) { installed, count ->
        promise.resolve(mapOf("installed" to installed, "webViewCount" to count))
      }
    }

    Function("uninstallWebViewMessageVoiceBridge") {
      webViewBridge?.uninstall(appContext.currentActivity)
    }

    Function("updateWebViewVoicePlayingState") { messageId: String? ->
      webViewBridge?.updatePlayingState(appContext.currentActivity, messageId)
    }

    Function("updateWebViewAudioBubbleState") { options: Map<String, Any?> ->
      webViewBridge?.updateAudioBubbleState(
        activity = appContext.currentActivity,
        activeKey = options["activeKey"] as? String,
        status = (options["status"] as? String)?.ifBlank { "idle" } ?: "idle",
        errorKey = options["errorKey"] as? String,
        errorMessage = options["errorMessage"] as? String
      )
    }

    AsyncFunction("getVoiceAudioCacheEntry") { key: String, promise: Promise ->
      val store = getAudioCacheStore()
      if (store == null) {
        promise.resolve(mapOf("hit" to false))
        return@AsyncFunction
      }
      promise.resolve(store.get(key))
    }

    AsyncFunction("putVoiceAudioCacheBase64") { options: Map<String, Any?>, promise: Promise ->
      val store = getAudioCacheStore()
      if (store == null) {
        promise.resolve(mapOf("ok" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      val key = (options["key"] as? String).orEmpty()
      val base64 = (options["base64"] as? String).orEmpty()
      val maxEntries = (options["maxEntries"] as? Number)?.toInt() ?: 30
      val maxBytes = (options["maxBytes"] as? Number)?.toLong() ?: (30L * 1024L * 1024L)
      promise.resolve(store.putBase64(key, base64, maxEntries, maxBytes))
    }

    AsyncFunction("startListening") { options: Map<String, Any?>, promise: Promise ->
      val controller = getStt()
      if (controller == null) {
        promise.resolve(mapOf("started" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      val locale = (options["locale"] as? String)?.ifBlank { "zh-CN" } ?: "zh-CN"
      val silenceTimeoutMs = (options["silenceTimeoutMs"] as? Number)?.toInt() ?: 1500
      val possibleSilenceTimeoutMs =
        (options["possibleSilenceTimeoutMs"] as? Number)?.toInt() ?: (silenceTimeoutMs * 3 / 4)
      val preferOffline = (options["preferOffline"] as? Boolean) ?: false

      controller.start(
        locale = locale,
        silenceTimeoutMs = silenceTimeoutMs,
        possibleSilenceTimeoutMs = possibleSilenceTimeoutMs,
        preferOffline = preferOffline
      ) { started, error ->
        promise.resolve(mapOf("started" to started, "error" to error))
      }
    }

    Function("stopListening") {
      sttController?.stop()
    }

    Function("cancelListening") {
      sttController?.cancel()
    }

    Function("setRecorderLevelProfile") { intervalMs: Int, enabled: Boolean ->
      audioRecorder?.setLevelEmitProfile(intervalMs, enabled)
    }

    AsyncFunction("startRecorderMonitoring") { options: Map<String, Any?>, promise: Promise ->
      val recorder = getAudioRecorder()
      if (recorder == null) {
        promise.resolve(mapOf("started" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      val sampleRate = (options["sampleRate"] as? Number)?.toInt() ?: 16_000
      val preRollMs = (options["preRollMs"] as? Number)?.toInt() ?: 500
      val levelIntervalMs = (options["levelIntervalMs"] as? Number)?.toInt() ?: 60
      val hardMaxCaptureMs = (options["hardMaxCaptureMs"] as? Number)?.toLong() ?: 65_000L
      val startImmediatelyCapturing = (options["startImmediatelyCapturing"] as? Boolean) ?: false
      promise.resolve(
        recorder.startMonitoring(
          requestedSampleRate = sampleRate,
          preRollMs = preRollMs,
          levelIntervalMs = levelIntervalMs,
          maxCaptureMs = hardMaxCaptureMs,
          startImmediatelyCapturing = startImmediatelyCapturing
        )
      )
    }

    Function("beginRecorderCapture") {
      getAudioRecorder()?.beginCapture() ?: mapOf("capturing" to false, "error" to "no_context")
    }

    Function("discardRecorderCapture") {
      audioRecorder?.discardCapture() ?: false
    }

    AsyncFunction("finishRecorderCapture") { options: Map<String, Any?>, promise: Promise ->
      val recorder = audioRecorder
      if (recorder == null) {
        promise.resolve(mapOf("ok" to false, "error" to "not_recording"))
        return@AsyncFunction
      }
      val trimTrailingSilenceMs = (options["trimTrailingSilenceMs"] as? Number)?.toInt() ?: 0
      val validateSpeech = (options["validateSpeech"] as? Boolean) ?: false
      val minVoicedMs = (options["minVoicedMs"] as? Number)?.toInt() ?: 380
      val minVoiceBandDb = (options["minVoiceBandDb"] as? Number)?.toDouble() ?: -33.0
      val minVoiceBandRatio = (options["minVoiceBandRatio"] as? Number)?.toDouble() ?: 0.38
      val maxCrestFactor = (options["maxCrestFactor"] as? Number)?.toDouble() ?: 9.8
      val maxZcr = (options["maxZcr"] as? Number)?.toDouble() ?: 0.42
      recorder.finishCapture(
        trimTrailingSilenceMs = trimTrailingSilenceMs,
        validateSpeech = validateSpeech,
        minVoicedMs = minVoicedMs,
        minVoiceBandDb = minVoiceBandDb,
        minVoiceBandRatio = minVoiceBandRatio,
        maxCrestFactor = maxCrestFactor,
        maxZcr = maxZcr
      ) { result ->
        promise.resolve(result)
      }
    }

    Function("stopRecorder") {
      audioRecorder?.stop()
    }

    AsyncFunction("readAudioFileBase64") { pathOrUri: String, promise: Promise ->
      val recorder = getAudioRecorder()
      if (recorder == null) {
        promise.resolve(mapOf("ok" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      recorder.readFileBase64(pathOrUri) { result ->
        promise.resolve(result)
      }
    }

    Function("deleteRecordedAudioFile") { pathOrUri: String ->
      getAudioRecorder()?.deleteCachedFile(pathOrUri) ?: false
    }

    AsyncFunction("fetchEdgeTtsAudio") { options: Map<String, Any?>, promise: Promise ->
      val client = getEdgeTts()
      if (client == null) {
        promise.resolve(mapOf("ok" to false, "statusCode" to 0, "error" to "no_context"))
        return@AsyncFunction
      }
      val requestId = (options["requestId"] as? String) ?: System.nanoTime().toString()
      val url = (options["url"] as? String).orEmpty()
      val configMessage = (options["configMessage"] as? String).orEmpty()
      val ssmlMessage = (options["ssmlMessage"] as? String).orEmpty()
      val timeoutMs = (options["timeoutMs"] as? Number)?.toLong() ?: 15_000L
      @Suppress("UNCHECKED_CAST")
      val rawHeaders = options["headers"] as? Map<String, Any?> ?: emptyMap()
      val headers = rawHeaders.mapNotNull { (k, v) ->
        if (v is String) k to v else null
      }.toMap()

      if (url.isBlank() || configMessage.isBlank() || ssmlMessage.isBlank()) {
        promise.resolve(mapOf("ok" to false, "statusCode" to 0, "error" to "invalid_request"))
        return@AsyncFunction
      }

      client.fetchAudio(
        requestId = requestId,
        url = url,
        headers = headers,
        configMessage = configMessage,
        ssmlMessage = ssmlMessage,
        timeoutMs = timeoutMs
      ) { result ->
        promise.resolve(result)
      }
    }

    AsyncFunction("fetchRelayTtsAudio") { options: Map<String, Any?>, promise: Promise ->
      val client = getEdgeTts()
      if (client == null) {
        promise.resolve(mapOf("ok" to false, "statusCode" to 0, "error" to "no_context"))
        return@AsyncFunction
      }
      val requestId = (options["requestId"] as? String) ?: System.nanoTime().toString()
      val url = (options["url"] as? String).orEmpty()
      val jsonBody = (options["jsonBody"] as? String).orEmpty()
      val timeoutMs = (options["timeoutMs"] as? Number)?.toLong() ?: 8_000L
      if (url.isBlank() || jsonBody.isBlank()) {
        promise.resolve(mapOf("ok" to false, "statusCode" to 0, "error" to "invalid_relay_request"))
        return@AsyncFunction
      }
      client.fetchRelayHttpAudio(
        requestId = requestId,
        url = url,
        jsonBody = jsonBody,
        timeoutMs = timeoutMs
      ) { result ->
        promise.resolve(result)
      }
    }

    Function("cancelTtsFetch") { requestId: String ->
      edgeTtsClient?.cancelFetch(requestId)
    }

    Function("cancelAllTtsFetches") {
      edgeTtsClient?.cancelAll()
    }

    AsyncFunction("playAudioFile") { uri: String, deleteAfterPlay: Boolean, promise: Promise ->
      val player = getAudioPlayer()
      if (player == null) {
        promise.resolve(mapOf("completed" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      player.playFile(uri, deleteAfterPlay) { result ->
        promise.resolve(result)
      }
    }

    Function("stopAudio") {
      audioPlayer?.stop()
    }

    AsyncFunction("isSystemTtsAvailable") { promise: Promise ->
      val engine = getSystemTts()
      if (engine == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      engine.isAvailable { available ->
        promise.resolve(available)
      }
    }

    AsyncFunction("speakSystemTts") { options: Map<String, Any?>, promise: Promise ->
      val engine = getSystemTts()
      if (engine == null) {
        promise.resolve(mapOf("completed" to false, "error" to "no_context"))
        return@AsyncFunction
      }
      val text = (options["text"] as? String).orEmpty()
      val locale = (options["locale"] as? String)?.ifBlank { "zh-CN" } ?: "zh-CN"
      val rate = (options["rate"] as? Number)?.toFloat() ?: 1.0f
      val utteranceId = (options["utteranceId"] as? String) ?: "utt-${System.nanoTime()}"
      engine.speak(text, locale, rate, utteranceId) { result ->
        promise.resolve(result)
      }
    }

    Function("stopSystemTts") {
      systemTts?.stop()
    }

    Function("cleanupAudioCache") {
      edgeTtsClient?.cleanupCache()
      audioRecorder?.cleanupCache()
      val ctx = appCtx
      if (ctx != null && edgeTtsClient == null) {
        val cutoff = System.currentTimeMillis() - 60_000L
        java.io.File(ctx.cacheDir, "orca-voice-chat").listFiles()?.forEach { f ->
          if (f.lastModified() < cutoff) {
            try {
              f.delete()
            } catch (_: Exception) {
            }
          }
        }
      }
      if (ctx != null && audioRecorder == null) {
        val cutoff = System.currentTimeMillis() - 60_000L
        java.io.File(ctx.cacheDir, "orca-voice-chat-rec").listFiles()?.forEach { f ->
          if (f.lastModified() < cutoff) {
            try {
              f.delete()
            } catch (_: Exception) {
            }
          }
        }
      }
    }

    OnDestroy {
      FloatingVoiceBubbleBridge.onBubbleAction = null
      FloatingVoiceBubbleBridge.onServiceStateChanged = null
      FloatingVoiceBubbleBridge.onDiag = null
      val cb = lifecycleCallbacks
      lifecycleCallbacks = null
      if (cb != null) {
        try {
          ((appCtx ?: cachedAppContext) as? Application)?.unregisterActivityLifecycleCallbacks(cb)
        } catch (_: Throwable) {
        }
      }
      synchronized(startedActivityIds) {
        startedActivityIds.clear()
      }
      (appCtx ?: cachedAppContext)?.let { FloatingVoiceBubbleService.stop(it) }
      synchronized(controllerLock) {
        sttController?.destroy()
        sttController = null
        audioRecorder?.destroy()
        audioRecorder = null
        audioPlayer?.destroy()
        audioPlayer = null
        focusController?.destroy()
        focusController = null
        systemTts?.destroy()
        systemTts = null
        edgeTtsClient?.destroy()
        edgeTtsClient = null
        webViewBridge?.destroy(appContext.currentActivity)
        webViewBridge = null
      }
    }
  }
}
