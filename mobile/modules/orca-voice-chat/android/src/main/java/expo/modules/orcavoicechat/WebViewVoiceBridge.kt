package expo.modules.orcavoicechat

import android.app.Activity
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebView
import org.json.JSONObject
import java.util.WeakHashMap

/**
 * Zero-invasion WebView JS bridge for injecting "播放语音 / 停止播报" into Orca's message action sheet.
 * Uses Android's WebMessageChannel + postWebMessage so it works on already-loaded WebViews without
 * reloading, without violating CSP, and without touching `orca-mobile-web-shell` or `window.orcaBridge`.
 */
internal class WebViewVoiceBridge(
  private val emitEvent: (String, Map<String, Any?>) -> Unit
) {
  companion object {
    private const val PORT_HANDSHAKE_TOKEN = "__ORCA_VOICE_PORT_V1__"
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val attachedPorts = WeakHashMap<WebView, WebMessagePort>()
  @Volatile
  private var lastPlayingMessageId: String? = null
  @Volatile
  private var lastBubbleStateJson: String? = null

  fun install(activity: Activity?, script: String, onDone: (installed: Boolean, count: Int) -> Unit) {
    if (activity == null || activity.isFinishing || activity.isDestroyed) {
      onDone(false, 0)
      return
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
      onDone(false, 0)
      return
    }
    activity.runOnUiThread {
      try {
        val webViews = findVisibleWebViews(activity.window?.decorView)
        if (webViews.isEmpty()) {
          onDone(false, 0)
          return@runOnUiThread
        }
        var installedCount = 0
        for (wv in webViews) {
          if (attachToWebView(wv, script)) {
            installedCount += 1
          }
        }
        onDone(installedCount > 0, installedCount)
      } catch (_: Exception) {
        onDone(false, 0)
      }
    }
  }

  fun updatePlayingState(activity: Activity?, messageId: String?) {
    lastPlayingMessageId = messageId
    val payload = JSONObject().apply {
      put("type", "playing_state")
      put("messageId", messageId ?: JSONObject.NULL)
    }.toString()
    postToAllPorts(activity, payload)
  }

  fun updateAudioBubbleState(
    activity: Activity?,
    activeKey: String?,
    status: String,
    errorKey: String?,
    errorMessage: String?
  ) {
    val payload = JSONObject().apply {
      put("type", "audio_bubble_state")
      put("activeKey", activeKey ?: JSONObject.NULL)
      put("status", status)
      put("errorKey", errorKey ?: JSONObject.NULL)
      put("errorMessage", errorMessage ?: JSONObject.NULL)
    }.toString()
    lastBubbleStateJson = payload
    postToAllPorts(activity, payload)
  }

  private fun postToAllPorts(activity: Activity?, payload: String) {
    if (activity == null || activity.isFinishing || activity.isDestroyed) {
      return
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
      return
    }
    activity.runOnUiThread {
      val iterator = attachedPorts.entries.iterator()
      while (iterator.hasNext()) {
        val entry = iterator.next()
        try {
          entry.value.postMessage(WebMessage(payload))
        } catch (_: Exception) {
          try {
            entry.value.close()
          } catch (_: Exception) {
          }
          iterator.remove()
        }
      }
    }
  }

  fun uninstall(activity: Activity?) {
    val cleanup = {
      val webViews = attachedPorts.keys.toList()
      for (wv in webViews) {
        try {
          wv.evaluateJavascript(
            "(function(){try{window.__orcaVoiceMenuBridgeV1&&window.__orcaVoiceMenuBridgeV1.uninstall&&window.__orcaVoiceMenuBridgeV1.uninstall();}catch(_){}})()",
            null
          )
        } catch (_: Exception) {
        }
      }
      for (port in attachedPorts.values) {
        try {
          port.close()
        } catch (_: Exception) {
        }
      }
      attachedPorts.clear()
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      cleanup()
    } else if (activity != null && !activity.isDestroyed) {
      activity.runOnUiThread(cleanup)
    } else {
      mainHandler.post(cleanup)
    }
  }

  fun destroy(activity: Activity?) {
    uninstall(activity)
  }

  private fun attachToWebView(webView: WebView, script: String): Boolean {
    return try {
      webView.evaluateJavascript(script) {
        try {
          attachedPorts.remove(webView)?.close()
        } catch (_: Exception) {
        }
        try {
          val channel = webView.createWebMessageChannel()
          val hostPort = channel[0]
          val pagePort = channel[1]
          hostPort.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(port: WebMessagePort, message: WebMessage) {
              handlePageMessage(message.data)
            }
          })
          attachedPorts[webView] = hostPort
          webView.postWebMessage(
            WebMessage(PORT_HANDSHAKE_TOKEN, arrayOf(pagePort)),
            Uri.parse("*")
          )
          // Sync latest playing and audio-bubble states immediately after port transfer.
          val currentPlaying = lastPlayingMessageId
          if (currentPlaying != null) {
            val initPayload = JSONObject().apply {
              put("type", "playing_state")
              put("messageId", currentPlaying)
            }.toString()
            hostPort.postMessage(WebMessage(initPayload))
          }
          val bubbleState = lastBubbleStateJson
          if (bubbleState != null) {
            hostPort.postMessage(WebMessage(bubbleState))
          }
        } catch (_: Exception) {
        }
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun handlePageMessage(rawJson: String?) {
    if (rawJson.isNullOrBlank()) return
    try {
      val obj = JSONObject(rawJson)
      when (obj.optString("type")) {
        "toggle_speak_message" -> {
          val messageId = obj.optString("messageId", "")
          val text = obj.optString("text", "")
          val isAudioRef = obj.optBoolean("isAudioRef", false)
          emitEvent(
            "onWebMessageSpeakRequest",
            mapOf(
              "messageId" to messageId,
              "text" to text,
              "isAudioRef" to isAudioRef
            )
          )
        }
        "toggle_play_audio_bubble" -> {
          val bubbleKey = obj.optString("bubbleKey", "")
          val audioPath = obj.optString("audioPath", "")
          if (audioPath.isNotBlank()) {
            emitEvent(
              "onWebAudioBubbleToggle",
              mapOf(
                "bubbleKey" to bubbleKey.ifBlank { audioPath },
                "audioPath" to audioPath
              )
            )
          }
        }
      }
    } catch (_: Exception) {
    }
  }

  private fun findVisibleWebViews(root: View?): List<WebView> {
    if (root == null) return emptyList()
    val result = mutableListOf<WebView>()
    fun walk(view: View) {
      if (view is WebView) {
        if (view.isAttachedToWindow && view.visibility == View.VISIBLE) {
          result.add(view)
        }
        return
      }
      if (view is ViewGroup) {
        for (i in 0 until view.childCount) {
          walk(view.getChildAt(i))
        }
      }
    }
    walk(root)
    return result
  }
}
