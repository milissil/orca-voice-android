import { useEffect } from 'react'
import { AppState } from 'react-native'
import { OrcaVoiceChat } from '../../../../modules/orca-voice-chat/src/index'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { nativeVoiceAudioBubblePlayer } from '../audio/native-voice-audio-bubble-runtime'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { VoiceChatEngine } from '../voice-chat-engine'
import { buildWebViewMessageVoiceBridgeScript } from './message-action-voice-bridge'

/**
 * Installs and maintains the Android WebView voice bridge (long-press "播放语音" + inline
 * WeChat raw-audio voice bubbles) plus native foreground-service diagnostics logging.
 */
export function useWebViewVoiceBridge(args: {
  supported: boolean
  engine: VoiceChatEngine
  rpcClientRef: React.MutableRefObject<RpcClient | null>
  routeKey: string
  speakingMessageId: string | null
  stopBubblePlayback: boolean
}): void {
  const { supported, engine, rpcClientRef, routeKey, speakingMessageId, stopBubblePlayback } = args

  useEffect(() => {
    const nativeMod = OrcaVoiceChat
    if (!supported || !nativeMod) {
      return
    }
    const diagSub = nativeMod.addListener('onBackgroundServiceDiag', (event) => {
      logVoiceDiag(event.stage, event.detail)
    })
    return () => {
      diagSub.remove()
    }
  }, [supported])

  useEffect(() => {
    const nativeMod = OrcaVoiceChat
    if (!supported || !nativeMod) {
      return
    }
    const speakSub = nativeMod.addListener('onWebMessageSpeakRequest', (event) => {
      nativeVoiceAudioBubblePlayer.stop()
      engine.handleWebMessageSpeakRequest(event)
    })
    const bubbleToggleSub = nativeMod.addListener('onWebAudioBubbleToggle', (event) => {
      void nativeVoiceAudioBubblePlayer.toggle({
        key: event.bubbleKey,
        audioPath: event.audioPath,
        client: rpcClientRef.current
      })
    })
    const unsubBubbleState = nativeVoiceAudioBubblePlayer.subscribe(() => {
      nativeMod.updateWebViewAudioBubbleState?.(nativeVoiceAudioBubblePlayer.getSnapshot())
    })
    nativeMod.updateWebViewAudioBubbleState?.(nativeVoiceAudioBubblePlayer.getSnapshot())

    const script = buildWebViewMessageVoiceBridgeScript()
    let alive = true
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    const installOnce = (allowRetry: boolean) => {
      void nativeMod
        .installWebViewMessageVoiceBridge(script)
        .then((res) => {
          if (alive && allowRetry && !res.installed) {
            retryTimer = setTimeout(() => installOnce(false), 700)
          }
        })
        .catch((err: unknown) => {
          logVoiceDiag('webview.bridge.err', err instanceof Error ? err.message : String(err))
        })
    }
    installOnce(true)
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (alive && nextState === 'active') {
        installOnce(false)
      }
    })
    return () => {
      alive = false
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
      }
      appSub.remove()
      speakSub.remove()
      bubbleToggleSub.remove()
      unsubBubbleState()
      nativeMod.uninstallWebViewMessageVoiceBridge?.()
    }
  }, [supported, engine, rpcClientRef, routeKey])

  useEffect(() => {
    if (supported && OrcaVoiceChat) {
      OrcaVoiceChat.updateWebViewVoicePlayingState(speakingMessageId)
    }
  }, [supported, speakingMessageId])

  useEffect(() => {
    if (stopBubblePlayback) {
      nativeVoiceAudioBubblePlayer.stop()
    }
  }, [stopBubblePlayback])
}
