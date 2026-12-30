package expo.modules.orcavoicechat

import android.content.Context
import android.net.Uri
import android.util.Base64
import java.io.File
import java.io.FileOutputStream

/**
 * Bounded disk-backed LRU cache for played/sent raw voice-message bubbles.
 * Stored under `cacheDir/orca-voice-chat-bubbles` so temporary recorder/TTS cache sweeps never wipe it.
 */
internal class VoiceAudioCacheStore(context: Context) {
  companion object {
    private const val CACHE_DIR_NAME = "orca-voice-chat-bubbles"
    private const val DEFAULT_MAX_ENTRIES = 30
    private const val DEFAULT_MAX_BYTES = 30L * 1024L * 1024L
    private const val MAX_SINGLE_FILE_BYTES = 20L * 1024L * 1024L
    private val SAFE_KEY_REGEX = Regex("^[a-zA-Z0-9_-]{4,80}\\.(?:m4a|wav|mp3|aac|ogg|opus)$")
  }

  private val cacheDir: File = File(context.cacheDir, CACHE_DIR_NAME).apply { mkdirs() }
  private val lock = Any()

  private fun resolveSafeFile(key: String): File? {
    if (!SAFE_KEY_REGEX.matches(key)) return null
    val root = try {
      cacheDir.canonicalPath
    } catch (_: Exception) {
      return null
    }
    return try {
      val target = File(cacheDir, key).canonicalFile
      if (target.path.startsWith(root + File.separator)) target else null
    } catch (_: Exception) {
      null
    }
  }

  fun get(key: String): Map<String, Any?> = synchronized(lock) {
    val file = resolveSafeFile(key)
    if (file == null || !file.exists() || !file.isFile) {
      return mapOf("hit" to false)
    }
    val size = file.length()
    if (size <= 0L) {
      try {
        file.delete()
      } catch (_: Exception) {
      }
      return mapOf("hit" to false)
    }
    try {
      file.setLastModified(System.currentTimeMillis())
    } catch (_: Exception) {
    }
    mapOf(
      "hit" to true,
      "uri" to Uri.fromFile(file).toString(),
      "path" to file.absolutePath,
      "bytes" to size
    )
  }

  fun putBase64(
    key: String,
    base64: String,
    maxEntries: Int = DEFAULT_MAX_ENTRIES,
    maxBytes: Long = DEFAULT_MAX_BYTES
  ): Map<String, Any?> = synchronized(lock) {
    val target = resolveSafeFile(key)
      ?: return mapOf("ok" to false, "error" to "invalid_cache_key")
    if (base64.isBlank()) {
      return mapOf("ok" to false, "error" to "empty_audio_base64")
    }
    val bytes = try {
      Base64.decode(base64, Base64.DEFAULT)
    } catch (e: Exception) {
      return mapOf("ok" to false, "error" to "invalid_base64: ${e.message ?: "decode_failed"}")
    }
    if (bytes.isEmpty() || bytes.size.toLong() > MAX_SINGLE_FILE_BYTES) {
      return mapOf("ok" to false, "error" to "invalid_audio_bytes_${bytes.size}")
    }

    cacheDir.mkdirs()
    val tmp = File(cacheDir, ".tmp-${System.nanoTime()}-$key")
    try {
      FileOutputStream(tmp).use { out ->
        out.write(bytes)
        out.fd.sync()
      }
      if (target.exists()) {
        target.delete()
      }
      if (!tmp.renameTo(target)) {
        tmp.copyTo(target, overwrite = true)
        tmp.delete()
      }
      target.setLastModified(System.currentTimeMillis())
      val evicted = evictLruLocked(
        keepName = target.name,
        maxEntries = maxEntries.coerceIn(1, 200),
        maxBytes = maxBytes.coerceIn(1024L * 1024L, 200L * 1024L * 1024L)
      )
      mapOf(
        "ok" to true,
        "uri" to Uri.fromFile(target).toString(),
        "path" to target.absolutePath,
        "bytes" to target.length(),
        "evictedCount" to evicted
      )
    } catch (e: Exception) {
      try {
        tmp.delete()
      } catch (_: Exception) {
      }
      mapOf("ok" to false, "error" to (e.message ?: "cache_write_failed"))
    }
  }

  private fun evictLruLocked(keepName: String, maxEntries: Int, maxBytes: Long): Int {
    val files = cacheDir.listFiles { f -> f.isFile && !f.name.startsWith(".tmp-") }
      ?.sortedBy { it.lastModified() }
      ?.toMutableList()
      ?: return 0
    var totalBytes = 0L
    for (f in files) {
      totalBytes += f.length()
    }
    var evicted = 0
    val iter = files.iterator()
    while (iter.hasNext() && (files.size - evicted > maxEntries || totalBytes > maxBytes)) {
      val f = iter.next()
      if (f.name == keepName) continue
      val len = f.length()
      if (try { f.delete() } catch (_: Exception) { false }) {
        totalBytes -= len
        evicted += 1
      }
    }
    return evicted
  }
}
