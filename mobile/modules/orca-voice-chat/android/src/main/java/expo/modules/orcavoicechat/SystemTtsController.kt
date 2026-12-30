package expo.modules.orcavoicechat

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal class SystemTtsController(
  private val context: Context,
  private val focusController: VoiceAudioFocusController? = null
) {
  companion object {
    private const val INIT_TIMEOUT_MS = 8_000L
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val lock = Any()
  private var tts: TextToSpeech? = null
  private var activeEngineName: String? = null
  private var lastInitError: String = "system_tts_not_initialized"
  private var initialized = false
  private var initializing = false
  @Volatile
  private var destroyed = false
  private val stopEpoch = AtomicLong(0L)
  private val initWaiters = mutableListOf<(Boolean, String?) -> Unit>()
  private val activeUtterances = ConcurrentHashMap<String, (Map<String, Any?>) -> Unit>()

  private fun discoverInstalledTtsPackages(): List<String> {
    return try {
      val intent = Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE)
      val services = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.queryIntentServices(
          intent,
          android.content.pm.PackageManager.ResolveInfoFlags.of(0L)
        )
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.queryIntentServices(intent, 0)
      }
      services.mapNotNull { it.serviceInfo?.packageName }.distinct()
    } catch (_: Exception) {
      emptyList()
    }
  }

  private fun ensureInitialized(callback: (Boolean, String?) -> Unit) {
    if (destroyed) {
      callback(false, "system_tts_destroyed")
      return
    }
    synchronized(lock) {
      if (destroyed) {
        callback(false, "system_tts_destroyed")
        return
      }
      if (initialized && tts != null) {
        callback(true, null)
        return
      }
      initWaiters.add(callback)
      if (initializing) return
      initializing = true
    }

    val installed = discoverInstalledTtsPackages()
    // Try system default (null) first, then fall back to each installed TTS engine package on Chinese ROMs.
    val candidates: List<String?> = buildList {
      add(null)
      for (pkg in installed) {
        add(pkg)
      }
    }
    val failures = mutableListOf<String>()
    tryInitCandidate(candidates, 0, installed, failures)
  }

  private fun tryInitCandidate(
    candidates: List<String?>,
    index: Int,
    installed: List<String>,
    failures: MutableList<String>
  ) {
    if (index >= candidates.size) {
      val summary = if (installed.isEmpty()) {
        "system_tts_no_engine_installed (${failures.joinToString("; ")})"
      } else {
        "system_tts_init_failed (${failures.joinToString("; ")}; installed=${installed.joinToString(",")})"
      }
      synchronized(lock) { lastInitError = summary }
      completeInit(false, summary)
      return
    }

    val enginePkg = candidates[index]
    val label = enginePkg ?: "default"
    val settled = AtomicBoolean(false)
    val holder = arrayOfNulls<TextToSpeech>(1)

    val timeoutRunnable = Runnable {
      if (settled.compareAndSet(false, true)) {
        try {
          holder[0]?.shutdown()
        } catch (_: Exception) {
        }
        failures.add("$label:timeout")
        tryInitCandidate(candidates, index + 1, installed, failures)
      }
    }
    mainHandler.postDelayed(timeoutRunnable, INIT_TIMEOUT_MS)

    mainHandler.post {
      try {
        val listener = TextToSpeech.OnInitListener { status ->
          mainHandler.removeCallbacks(timeoutRunnable)
          if (!settled.compareAndSet(false, true)) return@OnInitListener
          // Defer reading holder[0] to the next main-loop tick so synchronous onInit callbacks never race assignment.
          mainHandler.post {
            val instance = holder[0]
            if (destroyed) {
              try {
                instance?.shutdown()
              } catch (_: Exception) {
              }
              completeInit(false, "system_tts_destroyed")
              return@post
            }
            if (status == TextToSpeech.SUCCESS && instance != null) {
              configureEngine(instance, label)
              synchronized(lock) {
                tts = instance
                activeEngineName = label
                initialized = true
                lastInitError = ""
              }
              completeInit(true, null)
            } else {
              try {
                instance?.shutdown()
              } catch (_: Exception) {
              }
              failures.add("$label:status=$status")
              tryInitCandidate(candidates, index + 1, installed, failures)
            }
          }
        }
        holder[0] = if (enginePkg == null) {
          TextToSpeech(context, listener)
        } else {
          TextToSpeech(context, listener, enginePkg)
        }
      } catch (e: Exception) {
        mainHandler.removeCallbacks(timeoutRunnable)
        if (settled.compareAndSet(false, true)) {
          try {
            holder[0]?.shutdown()
          } catch (_: Exception) {
          }
          failures.add("$label:${e.javaClass.simpleName}:${e.message ?: "err"}")
          tryInitCandidate(candidates, index + 1, installed, failures)
        }
      }
    }
  }

  private fun configureEngine(instance: TextToSpeech, engineLabel: String) {
    try {
      instance.setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      )
    } catch (_: Exception) {
    }
    instance.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(utteranceId: String?) = Unit

      override fun onDone(utteranceId: String?) {
        if (utteranceId == null) return
        activeUtterances.remove(utteranceId)?.invoke(mapOf("completed" to true))
      }

      override fun onStop(utteranceId: String?, interrupted: Boolean) {
        if (utteranceId == null) return
        activeUtterances.remove(utteranceId)?.invoke(
          mapOf("completed" to false, "interrupted" to true)
        )
      }

      @Deprecated("Deprecated in Android API")
      override fun onError(utteranceId: String?) {
        if (utteranceId == null) return
        activeUtterances.remove(utteranceId)?.invoke(
          mapOf("completed" to false, "error" to "system_tts_error($engineLabel)")
        )
      }

      override fun onError(utteranceId: String?, errorCode: Int) {
        if (utteranceId == null) return
        activeUtterances.remove(utteranceId)?.invoke(
          mapOf("completed" to false, "error" to "system_tts_error($engineLabel,code=$errorCode)")
        )
      }
    })
  }

  private fun completeInit(ok: Boolean, errorDetail: String?) {
    val waiters = synchronized(lock) {
      initializing = false
      val copy = initWaiters.toList()
      initWaiters.clear()
      copy
    }
    for (waiter in waiters) {
      waiter(ok, errorDetail)
    }
  }

  fun isAvailable(onDone: (Boolean) -> Unit) {
    ensureInitialized { ok, _ -> onDone(ok) }
  }

  fun speak(
    text: String,
    localeTag: String,
    rate: Float,
    utteranceId: String,
    onDone: (Map<String, Any?>) -> Unit
  ) {
    if (text.isBlank()) {
      onDone(mapOf("completed" to true))
      return
    }
    val requestEpoch = stopEpoch.get()
    val settled = AtomicBoolean(false)
    val finishOnce: (Map<String, Any?>) -> Unit = { result ->
      if (settled.compareAndSet(false, true)) {
        activeUtterances.remove(utteranceId)
        focusController?.releasePlaybackFocus()
        onDone(result)
      }
    }
    // Register before ensureInitialized so stop() during cold init immediately cancels this utterance.
    activeUtterances[utteranceId] = finishOnce

    ensureInitialized { ok, errorDetail ->
      if (requestEpoch != stopEpoch.get() || settled.get()) {
        finishOnce(mapOf("completed" to false, "interrupted" to true))
        return@ensureInitialized
      }
      if (!ok) {
        val reason = errorDetail ?: synchronized(lock) { lastInitError }
        finishOnce(mapOf("completed" to false, "error" to reason.ifBlank { "system_tts_unavailable" }))
        return@ensureInitialized
      }
      val engine = synchronized(lock) { tts }
      val engineName = synchronized(lock) { activeEngineName ?: "default" }
      if (engine == null) {
        finishOnce(mapOf("completed" to false, "error" to "system_tts_engine_null"))
        return@ensureInitialized
      }

      try {
        val targetLocale = Locale.forLanguageTag(localeTag)
        val langResult = engine.setLanguage(targetLocale)
        if (langResult == TextToSpeech.LANG_MISSING_DATA || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
          engine.setLanguage(Locale.SIMPLIFIED_CHINESE)
        }
        engine.setSpeechRate(rate.coerceIn(0.5f, 2.0f))

        if (requestEpoch != stopEpoch.get() || settled.get()) {
          finishOnce(mapOf("completed" to false, "interrupted" to true))
          return@ensureInitialized
        }

        val params = Bundle().apply {
          putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, utteranceId)
        }
        focusController?.acquirePlaybackFocus()
        val queued = engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, utteranceId)
        if (queued != TextToSpeech.SUCCESS) {
          finishOnce(mapOf("completed" to false, "error" to "system_tts_speak_failed($engineName,rc=$queued)"))
        }
      } catch (e: Exception) {
        finishOnce(
          mapOf(
            "completed" to false,
            "error" to "system_tts_exception($engineName):${e.javaClass.simpleName}:${e.message ?: "err"}"
          )
        )
      }
    }
  }

  fun stop() {
    stopEpoch.incrementAndGet()
    val engine = synchronized(lock) { tts }
    try {
      engine?.stop()
    } catch (_: Exception) {
    }
    val pending = activeUtterances.keys.toList()
    for (id in pending) {
      activeUtterances.remove(id)?.invoke(mapOf("completed" to false, "interrupted" to true))
    }
  }

  fun destroy() {
    destroyed = true
    mainHandler.removeCallbacksAndMessages(null)
    stop()
    completeInit(false, "system_tts_destroyed")
    val engine = synchronized(lock) {
      val current = tts
      tts = null
      initialized = false
      current
    }
    try {
      engine?.shutdown()
    } catch (_: Exception) {
    }
  }
}
