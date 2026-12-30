package expo.modules.orcavoicechat

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

internal fun resolveAudioFilePath(uriString: String): String? {
  if (uriString.isBlank()) return null
  return if (uriString.startsWith("file:")) {
    Uri.parse(uriString).path
  } else {
    uriString
  }
}

internal class VoiceAudioPlayer(
  private val focusController: VoiceAudioFocusController
) {
  private val lock = Any()
  private var mediaPlayer: MediaPlayer? = null
  private var activeCancel: (() -> Unit)? = null

  init {
    focusController.registerPlaybackStopper { stop() }
  }

  fun playFile(
    uriString: String,
    deleteAfterPlay: Boolean,
    onDone: (Map<String, Any?>) -> Unit
  ) {
    stop()

    val filePath = resolveAudioFilePath(uriString)
    val audioFile = if (!filePath.isNullOrBlank()) File(filePath) else null
    if (audioFile == null || !audioFile.exists()) {
      onDone(mapOf("completed" to false, "error" to "audio_file_missing"))
      return
    }

    val settled = AtomicBoolean(false)
    val player = MediaPlayer()

    fun releaseAndFinish(result: Map<String, Any?>) {
      if (!settled.compareAndSet(false, true)) return
      synchronized(lock) {
        if (mediaPlayer === player) {
          mediaPlayer = null
          activeCancel = null
        }
      }
      try {
        if (player.isPlaying) {
          player.stop()
        }
      } catch (_: Exception) {
      }
      try {
        player.release()
      } catch (_: Exception) {
      }
      focusController.releasePlaybackFocus()
      if (deleteAfterPlay) {
        try {
          audioFile.delete()
        } catch (_: Exception) {
        }
      }
      onDone(result)
    }

    synchronized(lock) {
      mediaPlayer = player
      activeCancel = {
        releaseAndFinish(mapOf("completed" to false, "interrupted" to true))
      }
    }

    try {
      focusController.acquirePlaybackFocus()
      player.setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      )
      player.setDataSource(audioFile.absolutePath)
      player.setOnCompletionListener {
        releaseAndFinish(mapOf("completed" to true))
      }
      player.setOnErrorListener { _, what, extra ->
        releaseAndFinish(mapOf("completed" to false, "error" to "media_error_${what}_$extra"))
        true
      }
      player.setOnPreparedListener { mp ->
        if (settled.get()) return@setOnPreparedListener
        try {
          mp.start()
        } catch (e: Exception) {
          releaseAndFinish(mapOf("completed" to false, "error" to (e.message ?: "start_failed")))
        }
      }
      player.prepareAsync()
    } catch (e: Exception) {
      releaseAndFinish(mapOf("completed" to false, "error" to (e.message ?: "prepare_failed")))
    }
  }

  fun stop() {
    val cancel = synchronized(lock) { activeCancel }
    cancel?.invoke()
  }

  fun destroy() {
    focusController.registerPlaybackStopper(null)
    stop()
  }
}
