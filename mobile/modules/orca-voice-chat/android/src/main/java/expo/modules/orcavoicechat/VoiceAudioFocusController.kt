package expo.modules.orcavoicechat

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build

/**
 * Unified AudioFocus coordinator for both single-clip TTS playback and continuous background calls.
 * Sharing one AudioFocusRequest prevents our own TTS playback from stealing focus from our own call.
 */
internal class VoiceAudioFocusController(
  context: Context,
  private val onFocusChanged: (state: String, reason: String) -> Unit
) {
  private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
  private val lock = Any()

  private var callFocusHeld = false
  private var playbackFocusHeld = false
  private var activeFocusRequest: AudioFocusRequest? = null
  private var playbackStopper: (() -> Unit)? = null

  private val speechAudioAttributes: AudioAttributes by lazy {
    AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
  }

  private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    when (focusChange) {
      AudioManager.AUDIOFOCUS_LOSS -> {
        val stopper = synchronized(lock) {
          callFocusHeld = false
          playbackFocusHeld = false
          playbackStopper
        }
        stopper?.invoke()
        onFocusChanged("loss", "audiofocus_loss")
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
        val stopper = synchronized(lock) {
          callFocusHeld = false
          playbackFocusHeld = false
          playbackStopper
        }
        stopper?.invoke()
        onFocusChanged("loss_transient", "audiofocus_loss_transient")
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        // Brief notification chimes (WeChat ding / nav chime) should NOT cancel live speech or pause calls.
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        onFocusChanged("gain", "audiofocus_gain")
      }
    }
  }

  fun registerPlaybackStopper(stopper: (() -> Unit)?) {
    synchronized(lock) {
      playbackStopper = stopper
    }
  }

  fun acquireCallFocus(force: Boolean = false): Boolean {
    synchronized(lock) {
      if (!force && callFocusHeld) {
        return true
      }
      abandonLocked()
      val granted = requestLocked(AudioManager.AUDIOFOCUS_GAIN)
      callFocusHeld = granted
      playbackFocusHeld = false
      return granted
    }
  }

  fun releaseCallFocus() {
    synchronized(lock) {
      if (!callFocusHeld) {
        return
      }
      callFocusHeld = false
      if (!playbackFocusHeld) {
        abandonLocked()
      }
    }
  }

  fun acquirePlaybackFocus() {
    synchronized(lock) {
      playbackFocusHeld = true
      if (callFocusHeld) {
        return
      }
      abandonLocked()
      requestLocked(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
    }
  }

  fun releasePlaybackFocus() {
    synchronized(lock) {
      playbackFocusHeld = false
      if (callFocusHeld) {
        return
      }
      abandonLocked()
    }
  }

  fun destroy() {
    synchronized(lock) {
      callFocusHeld = false
      playbackFocusHeld = false
      playbackStopper = null
      abandonLocked()
    }
  }

  private fun requestLocked(focusGain: Int): Boolean {
    val am = audioManager ?: return false
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val req = AudioFocusRequest.Builder(focusGain)
          .setAudioAttributes(speechAudioAttributes)
          .setOnAudioFocusChangeListener(focusChangeListener)
          .setAcceptsDelayedFocusGain(false)
          .build()
        activeFocusRequest = req
        am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      } else {
        @Suppress("DEPRECATION")
        am.requestAudioFocus(
          focusChangeListener,
          AudioManager.STREAM_MUSIC,
          focusGain
        ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun abandonLocked() {
    val am = audioManager ?: return
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        activeFocusRequest?.let { am.abandonAudioFocusRequest(it) }
        activeFocusRequest = null
      } else {
        @Suppress("DEPRECATION")
        am.abandonAudioFocus(focusChangeListener)
      }
    } catch (_: Exception) {
    }
  }
}
