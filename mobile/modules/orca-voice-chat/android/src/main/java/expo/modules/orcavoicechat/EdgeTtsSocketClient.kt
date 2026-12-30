package expo.modules.orcavoicechat

import android.content.Context
import android.net.Uri
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal class EdgeTtsSocketClient(private val context: Context) {
  private val httpClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(25, TimeUnit.SECONDS)
    .writeTimeout(10, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .build()

  private val scheduler = Executors.newSingleThreadScheduledExecutor()
  private val activeSockets = ConcurrentHashMap<String, ActiveFetch>()

  private data class ActiveFetch(
    val cancelFn: () -> Unit
  )

  private fun cacheDir(): File {
    val dir = File(context.cacheDir, "orca-voice-chat")
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  fun fetchAudio(
    requestId: String,
    url: String,
    headers: Map<String, String>,
    configMessage: String,
    ssmlMessage: String,
    timeoutMs: Long,
    onDone: (Map<String, Any?>) -> Unit
  ) {
    val safeId = requestId.replace(Regex("[^a-zA-Z0-9_-]"), "").take(48).ifEmpty {
      System.nanoTime().toString()
    }
    val outFile = File(cacheDir(), "tts-$safeId.mp3")
    val settled = AtomicBoolean(false)
    val fileLock = Any()
    var outputStream: BufferedOutputStream? = null
    var totalBytes = 0L
    var chunkCount = 0
    var lastCloseCode = 0
    var lastCloseReason = ""
    var timeoutTask: ScheduledFuture<*>? = null
    var socketRef: WebSocket? = null
    val effectiveTimeoutMs = timeoutMs.coerceIn(3_000L, 30_000L)

    fun closeStream(deleteFile: Boolean) {
      synchronized(fileLock) {
        try {
          outputStream?.flush()
        } catch (_: Exception) {
        }
        try {
          outputStream?.close()
        } catch (_: Exception) {
        }
        outputStream = null
        if (deleteFile && outFile.exists()) {
          outFile.delete()
        }
      }
    }

    fun finish(result: Map<String, Any?>, deleteFile: Boolean) {
      if (!settled.compareAndSet(false, true)) return
      timeoutTask?.cancel(false)
      activeSockets.remove(requestId)
      closeStream(deleteFile)
      onDone(result)
    }

    val requestBuilder = Request.Builder().url(url)
    for ((key, value) in headers) {
      requestBuilder.header(key, value)
    }

    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (settled.get()) {
          webSocket.cancel()
          return
        }
        synchronized(fileLock) {
          try {
            outputStream = BufferedOutputStream(FileOutputStream(outFile))
          } catch (e: Exception) {
            finish(
              mapOf("ok" to false, "statusCode" to 0, "error" to (e.message ?: "file_open_failed")),
              deleteFile = true
            )
            webSocket.cancel()
            return
          }
        }
        webSocket.send(configMessage)
        webSocket.send(ssmlMessage)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (settled.get()) return
        if (text.contains("Path:turn.end")) {
          val bytesWritten: Long
          val chunks: Int
          synchronized(fileLock) {
            bytesWritten = totalBytes
            chunks = chunkCount
          }
          if (bytesWritten > 0L) {
            finish(
              mapOf(
                "ok" to true,
                "uri" to Uri.fromFile(outFile).toString(),
                "bytes" to bytesWritten.toDouble(),
                "chunks" to chunks
              ),
              deleteFile = false
            )
          } else {
            finish(
              mapOf("ok" to false, "statusCode" to 200, "error" to "no_audio_received"),
              deleteFile = true
            )
          }
          webSocket.close(1000, "done")
        }
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (settled.get()) return
        val raw = bytes.toByteArray()
        if (raw.size < 2) return
        val headerLen = ((raw[0].toInt() and 0xFF) shl 8) or (raw[1].toInt() and 0xFF)
        val audioOffset = 2 + headerLen
        if (audioOffset >= raw.size) return
        val headerText = String(raw, 2, headerLen, Charsets.UTF_8)
        if (!headerText.contains("Path:audio")) return

        val audioLen = raw.size - audioOffset
        synchronized(fileLock) {
          try {
            outputStream?.write(raw, audioOffset, audioLen)
            totalBytes += audioLen
            chunkCount += 1
          } catch (e: Exception) {
            finish(
              mapOf("ok" to false, "statusCode" to 0, "error" to (e.message ?: "file_write_failed")),
              deleteFile = true
            )
            webSocket.cancel()
          }
        }
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        lastCloseCode = code
        lastCloseReason = reason
        webSocket.close(code, reason)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (!settled.get()) {
          val detail = reason.ifEmpty { lastCloseReason }.ifEmpty { "closed_before_turn_end" }
          val effectiveCode = if (code != 0) code else lastCloseCode
          finish(
            mapOf(
              "ok" to false,
              "statusCode" to effectiveCode,
              "error" to "ws_close($effectiveCode): $detail"
            ),
            deleteFile = true
          )
        }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        val statusCode = response?.code ?: 0
        val serverDate = response?.header("Date")
        val httpSummary = if (response != null) "HTTP ${response.code} ${response.message}".trim() else ""
        val errClass = t.javaClass.simpleName
        val errMsg = t.message?.take(140).orEmpty()
        val detail = listOf(httpSummary, "$errClass${if (errMsg.isNotEmpty()) ": $errMsg" else ""}")
          .filter { it.isNotBlank() }
          .joinToString(" | ")
        finish(
          mapOf(
            "ok" to false,
            "statusCode" to statusCode,
            "serverDate" to serverDate,
            "error" to detail.ifBlank { "websocket_failure" }
          ),
          deleteFile = true
        )
      }
    }

    val cancelFn = {
      socketRef?.cancel()
      finish(
        mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "cancelled"),
        deleteFile = true
      )
    }
    activeSockets[requestId] = ActiveFetch(cancelFn)
    val ws = httpClient.newWebSocket(requestBuilder.build(), listener)
    socketRef = ws
    if (settled.get()) {
      ws.cancel()
    }

    timeoutTask = scheduler.schedule(
      {
        socketRef?.cancel()
        finish(
          mapOf("ok" to false, "statusCode" to 0, "error" to "ws_timeout(${effectiveTimeoutMs}ms)"),
          deleteFile = true
        )
      },
      effectiveTimeoutMs,
      TimeUnit.MILLISECONDS
    )
  }

  fun fetchRelayHttpAudio(
    requestId: String,
    url: String,
    jsonBody: String,
    timeoutMs: Long,
    onDone: (Map<String, Any?>) -> Unit
  ) {
    val safeId = requestId.replace(Regex("[^a-zA-Z0-9_-]"), "").take(48).ifEmpty {
      System.nanoTime().toString()
    }
    val outFile = File(cacheDir(), "tts-relay-$safeId.mp3")
    val settled = AtomicBoolean(false)
    val effectiveTimeoutMs = timeoutMs.coerceIn(2_000L, 25_000L)
    var timeoutTask: ScheduledFuture<*>? = null

    fun finish(result: Map<String, Any?>, deleteFile: Boolean) {
      if (!settled.compareAndSet(false, true)) return
      timeoutTask?.cancel(false)
      activeSockets.remove(requestId)
      if (deleteFile && outFile.exists()) {
        try {
          outFile.delete()
        } catch (_: Exception) {
        }
      }
      onDone(result)
    }

    val mediaType = "application/json; charset=utf-8".toMediaType()
    val request = try {
      Request.Builder()
        .url(url)
        .post(jsonBody.toRequestBody(mediaType))
        .header("Accept", "audio/mpeg")
        .build()
    } catch (e: Exception) {
      finish(
        mapOf(
          "ok" to false,
          "statusCode" to 0,
          "error" to "invalid_relay_url: ${e.message ?: url}"
        ),
        deleteFile = true
      )
      return
    }

    val relayClient = httpClient.newBuilder()
      .connectTimeout(minOf(effectiveTimeoutMs, 5_000L), TimeUnit.MILLISECONDS)
      .readTimeout(effectiveTimeoutMs, TimeUnit.MILLISECONDS)
      .writeTimeout(5_000L, TimeUnit.MILLISECONDS)
      .retryOnConnectionFailure(false)
      .build()
    val call = relayClient.newCall(request)

    activeSockets[requestId] = ActiveFetch {
      call.cancel()
      finish(
        mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "cancelled"),
        deleteFile = true
      )
    }

    timeoutTask = scheduler.schedule(
      {
        call.cancel()
        finish(
          mapOf("ok" to false, "statusCode" to 0, "error" to "relay_timeout(${effectiveTimeoutMs}ms)"),
          deleteFile = true
        )
      },
      effectiveTimeoutMs,
      TimeUnit.MILLISECONDS
    )

    call.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        val msg = e.message?.take(140).orEmpty()
        finish(
          mapOf(
            "ok" to false,
            "statusCode" to 0,
            "error" to "${e.javaClass.simpleName}${if (msg.isNotEmpty()) ": $msg" else ""}"
          ),
          deleteFile = true
        )
      }

      override fun onResponse(call: Call, response: Response) {
        response.use { res ->
          if (!res.isSuccessful) {
            val bodySnippet = try {
              res.body?.string()?.replace(Regex("\\s+"), " ")?.trim()?.take(120).orEmpty()
            } catch (_: Exception) {
              ""
            }
            finish(
              mapOf(
                "ok" to false,
                "statusCode" to res.code,
                "error" to "HTTP ${res.code}${if (bodySnippet.isNotEmpty()) ": $bodySnippet" else ""}"
              ),
              deleteFile = true
            )
            return
          }
          val bytes = try {
            res.body?.bytes()
          } catch (e: Exception) {
            finish(
              mapOf("ok" to false, "statusCode" to res.code, "error" to "read_body_failed: ${e.message}"),
              deleteFile = true
            )
            return
          }
          if (bytes == null || bytes.size < 128) {
            finish(
              mapOf("ok" to false, "statusCode" to res.code, "error" to "relay_empty_audio(${bytes?.size ?: 0}B)"),
              deleteFile = true
            )
            return
          }
          try {
            FileOutputStream(outFile).use { fos -> fos.write(bytes) }
            finish(
              mapOf(
                "ok" to true,
                "uri" to Uri.fromFile(outFile).toString(),
                "bytes" to bytes.size.toDouble(),
                "chunks" to 1
              ),
              deleteFile = false
            )
          } catch (e: Exception) {
            finish(
              mapOf("ok" to false, "statusCode" to 0, "error" to "file_write_failed: ${e.message}"),
              deleteFile = true
            )
          }
        }
      }
    })
  }

  fun cancelFetch(requestId: String) {
    activeSockets.remove(requestId)?.cancelFn?.invoke()
  }

  fun cancelAll() {
    val entries = activeSockets.values.toList()
    activeSockets.clear()
    for (entry in entries) {
      entry.cancelFn()
    }
  }

  fun cleanupCache() {
    val dir = File(context.cacheDir, "orca-voice-chat")
    if (dir.exists()) {
      val cutoff = System.currentTimeMillis() - 60_000L
      dir.listFiles()?.forEach { file ->
        if (file.lastModified() < cutoff) {
          try {
            file.delete()
          } catch (_: Exception) {
          }
        }
      }
    }
  }

  fun destroy() {
    cancelAll()
    cleanupCache()
    scheduler.shutdownNow()
    httpClient.dispatcher.executorService.shutdown()
    httpClient.connectionPool.evictAll()
  }
}
