package expo.modules.orcavoicechat

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

internal class SpeechRecognizerController(
  private val context: Context,
  private val emit: (eventName: String, body: Map<String, Any?>) -> Unit
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var activeSessionId: Long = 0L
  private var lastPartialText: String = ""
  private var lastRmsEmitMs: Long = 0L
  private var isListening: Boolean = false

  fun isAvailable(): Boolean = SpeechRecognizer.isRecognitionAvailable(context)

  fun start(
    locale: String,
    silenceTimeoutMs: Int,
    possibleSilenceTimeoutMs: Int,
    preferOffline: Boolean,
    onStarted: (started: Boolean, error: String?) -> Unit
  ) {
    mainHandler.post {
      if (!SpeechRecognizer.isRecognitionAvailable(context)) {
        onStarted(false, "stt_unavailable")
        return@post
      }

      destroyRecognizerLocked()
      val sessionId = ++activeSessionId
      lastPartialText = ""
      lastRmsEmitMs = 0L

      val instance = try {
        SpeechRecognizer.createSpeechRecognizer(context)
      } catch (e: Exception) {
        onStarted(false, e.message ?: "stt_create_failed")
        return@post
      }

      recognizer = instance
      isListening = true
      instance.setRecognitionListener(createListener(sessionId))

      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, locale)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, silenceTimeoutMs.toLong())
        putExtra(
          RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS,
          possibleSilenceTimeoutMs.toLong()
        )
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 700L)
        if (preferOffline) {
          putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        }
      }

      try {
        instance.startListening(intent)
        onStarted(true, null)
      } catch (e: Exception) {
        destroyRecognizerLocked()
        isListening = false
        onStarted(false, e.message ?: "stt_start_failed")
      }
    }
  }

  fun stop() {
    mainHandler.post {
      if (isListening) {
        try {
          recognizer?.stopListening()
        } catch (_: Exception) {
        }
      }
    }
  }

  fun cancel() {
    mainHandler.post {
      activeSessionId++
      isListening = false
      lastPartialText = ""
      destroyRecognizerLocked()
    }
  }

  fun destroy() {
    cancel()
  }

  private fun destroyRecognizerLocked() {
    val current = recognizer
    recognizer = null
    if (current != null) {
      try {
        current.cancel()
      } catch (_: Exception) {
      }
      try {
        current.destroy()
      } catch (_: Exception) {
      }
    }
  }

  private fun createListener(sessionId: Long): RecognitionListener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) {
      if (sessionId != activeSessionId) return
      emit("onSttReady", emptyMap())
    }

    override fun onBeginningOfSpeech() {
      if (sessionId != activeSessionId) return
      emit("onSttBeginSpeech", emptyMap())
    }

    override fun onRmsChanged(rmsdB: Float) {
      if (sessionId != activeSessionId) return
      val now = SystemClock.elapsedRealtime()
      if (now - lastRmsEmitMs < 80L) return
      lastRmsEmitMs = now
      emit("onSttRms", mapOf("rmsDb" to rmsdB.toDouble()))
    }

    override fun onBufferReceived(buffer: ByteArray?) = Unit

    override fun onEndOfSpeech() {
      if (sessionId != activeSessionId) return
      emit("onSttEndSpeech", emptyMap())
    }

    override fun onError(error: Int) {
      if (sessionId != activeSessionId) return
      isListening = false
      val fallbackText = lastPartialText.trim()
      lastPartialText = ""
      destroyRecognizerLocked()

      // Some OEM speech services fire ERROR_NO_MATCH after delivering partial text on manual stop.
      if (
        (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) &&
        fallbackText.isNotEmpty()
      ) {
        emit("onSttFinal", mapOf("text" to fallbackText, "alternatives" to listOf(fallbackText)))
        return
      }

      val (reason, recoverable) = mapError(error)
      emit("onSttError", mapOf("code" to error, "reason" to reason, "recoverable" to recoverable))
    }

    override fun onResults(results: Bundle?) {
      if (sessionId != activeSessionId) return
      isListening = false
      val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
      val best = matches?.firstOrNull()?.trim().orEmpty().ifEmpty { lastPartialText.trim() }
      lastPartialText = ""
      destroyRecognizerLocked()
      emit(
        "onSttFinal",
        mapOf(
          "text" to best,
          "alternatives" to (matches?.filter { it.isNotBlank() } ?: emptyList())
        )
      )
    }

    override fun onPartialResults(partialResults: Bundle?) {
      if (sessionId != activeSessionId) return
      val text = partialResults
        ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        ?.firstOrNull()
        ?.trim()
        .orEmpty()
      if (text.isNotEmpty()) {
        lastPartialText = text
        emit("onSttPartial", mapOf("text" to text))
      }
    }

    override fun onEvent(eventType: Int, params: Bundle?) = Unit
  }

  private fun mapError(error: Int): Pair<String, Boolean> = when (error) {
    SpeechRecognizer.ERROR_NO_MATCH -> "no_match" to true
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "speech_timeout" to true
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "recognizer_busy" to true
    SpeechRecognizer.ERROR_CLIENT -> "client_error" to true
    SpeechRecognizer.ERROR_NETWORK -> "network_error" to true
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network_timeout" to true
    SpeechRecognizer.ERROR_SERVER -> "server_error" to true
    SpeechRecognizer.ERROR_AUDIO -> "audio_error" to false
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission_denied" to false
    else -> "error_$error" to true
  }
}
