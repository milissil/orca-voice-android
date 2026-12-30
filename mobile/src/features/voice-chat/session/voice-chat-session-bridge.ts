import { structuredAgentSessionSendBody } from '../../../../../src/shared/agent-session/requests/structured-agent-session-send-mutation'
import { createSessionTabsTabDeltaDecoder } from '../../../../../src/shared/remote-runtime/session-graph/session-tabs-tab-delta'
import { structuredAgentSessionBlocksTooLarge } from '../../../../../src/shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { uploadMobileAgentSessionAttachment } from '../../../files/attachments/mobile-agent-session-attachment-upload'
import { randomV4Uuid } from '../../../platform/random-v4-uuid'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { requestStructuredAgentSessionMutation } from '../../../session/native-chat/agent-session/mobile-structured-agent-session-rpc'
import {
  startMobileTranscriptHold,
  subscribeTranscriptAfterHold
} from '../../../session/native-chat/agent-session/mobile-structured-transcript-subscription'
import { structuredSessionOperationId } from '../../../session/native-chat/agent-session/structured-session-operation-id'
import { mobileStructuredSendDelivery } from '../../../session/native-chat/composer/delivery/mobile-structured-send-delivery'
import { sessionTabsListRead } from '../../../session/tabs/mobile-session-tab-read-operations'
import { formatRawAudioVoicePrompt } from '../audio/voice-vad'
import {
  formatStructuredSendErrorDetail,
  logVoiceDiag
} from '../diagnostics/voice-chat-diagnostics'
import {
  extractSessionTargetsFromTabsPayload,
  pickVoiceChatTarget,
  type SessionTargetsSnapshot
} from './session-target-selector'
import {
  StructuredReplyTracker,
  type LatestAssistantReplyMeta,
  type TurnActivityHeartbeat
} from './structured-reply-tracker'
import {
  createTerminalVoiceChatChannel,
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE
} from './voice-chat-terminal-channel'

export {
  createTerminalVoiceChatChannel,
  extractSessionTargetsFromTabsPayload,
  pickVoiceChatTarget,
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE,
  type SessionTargetsSnapshot
}

const RECONNECT_BACKOFF_MS = [1000, 3000, 8000, 15_000] as const
/** Brief post-commit pause so the desktop attachment file is flushed & visible before read_file runs. */
export const UPLOAD_COMMIT_SETTLE_DELAY_MS = 250

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export type VoiceChatReplyCallbacks = {
  onAssistantText: (fullText: string) => void
  onTurnComplete: (finalText: string) => void
  onLatestAssistantReply?: (text: string, meta?: LatestAssistantReplyMeta) => void
  onTurnActivity?: (activity: TurnActivityHeartbeat) => void
  onInitialSnapshotProcessed?: () => void
  onError: (message: string) => void
}

export type VoiceAudioAttachmentPayload = {
  fileName: string
  base64: string
  durationMs: number
  isCancelled?: () => boolean
}

export type SendVoiceAudioResult = {
  ok: boolean
  uploadedPath?: string
  cancelled?: boolean
  error?: string
}

export interface VoiceChatSessionChannel {
  readonly sessionId?: string
  readonly supportsRawAudio: boolean
  sendMessage(text: string): Promise<{ ok: boolean; error?: string }>
  sendAudioMessage(audio: VoiceAudioAttachmentPayload): Promise<SendVoiceAudioResult>
  beginListeningForReply(): void
  stopListeningForReply(): void
  dispose(): void
}

export function createStructuredVoiceChatChannel(args: {
  client: RpcClient
  sessionId: string
  callbacks: VoiceChatReplyCallbacks
  uploadSettleDelayMs?: number
}): VoiceChatSessionChannel {
  const { client, sessionId, callbacks, uploadSettleDelayMs = UPLOAD_COMMIT_SETTLE_DELAY_MS } = args
  let disposed = false
  let streamDown = false
  let retries = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribe = (): void => {}

  const tracker = new StructuredReplyTracker({
    onAssistantText: callbacks.onAssistantText,
    onTurnComplete: callbacks.onTurnComplete,
    onLatestAssistantReply: callbacks.onLatestAssistantReply,
    onTurnActivity: callbacks.onTurnActivity,
    onInitialSnapshotProcessed: callbacks.onInitialSnapshotProcessed
  })

  const holderId = `voice-chat-${randomV4Uuid()}`
  const hold = startMobileTranscriptHold(client, sessionId, holderId, () => disposed)
  const openSubscribe = subscribeTranscriptAfterHold(client, hold.held, () => disposed)

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const scheduleReconnect = (): void => {
    if (disposed || reconnectTimer !== null) {
      return
    }
    const idx = Math.min(retries, RECONNECT_BACKOFF_MS.length - 1)
    const delay = RECONNECT_BACKOFF_MS[idx]!
    retries += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openStream()
    }, delay)
  }

  const stopStreamOnErrorOrEnd = (err?: unknown): void => {
    streamDown = true
    unsubscribe()
    unsubscribe = () => {}
    if (err !== undefined) {
      callbacks.onError(err instanceof Error ? err.message : '会话订阅异常')
    }
    scheduleReconnect()
  }

  const openStream = (): void => {
    if (disposed) {
      return
    }
    clearReconnectTimer()
    unsubscribe()
    unsubscribe = (): void => {}
    streamDown = false

    let ended = false
    void openSubscribe(
      { sessionId },
      (event) => {
        if (disposed || ended) {
          return
        }
        if (event.type === 'end') {
          ended = true
          stopStreamOnErrorOrEnd()
          return
        }
        retries = 0
        tracker.applyEvent(event)
      },
      (err) => {
        if (!disposed && !ended) {
          ended = true
          stopStreamOnErrorOrEnd(err)
        }
      },
      () => {
        if (!disposed && !ended) {
          ended = true
          stopStreamOnErrorOrEnd()
        }
      }
    ).then((handle) => {
      if (disposed || ended) {
        handle.unsubscribe()
      } else {
        unsubscribe = handle.unsubscribe
      }
    })
  }

  const stopStateWatch = client.onStateChange((connState) => {
    if (connState === 'connected' && !disposed) {
      retries = 0
      if (streamDown) {
        openStream()
      }
    }
  })

  openStream()

  const sendTextInternal = async (text: string): Promise<{ ok: boolean; error?: string }> => {
    const body = structuredAgentSessionSendBody(text, [])
    if (structuredAgentSessionBlocksTooLarge(body.blocks)) {
      tracker.stopListening()
      const msg = '[agentSession.send] 消息体积超过 256KB 上限'
      logVoiceDiag('send.err', msg)
      return { ok: false, error: msg }
    }

    // Wait briefly on cold open so we carry the real runtime fence instead of null.
    const fence = await tracker.waitForRuntimeFence(4_000)
    // Official operation ID format is `<13-digit-timestamp>-<32-hex>`, NOT a dashed UUID.
    const clientOperationId = structuredSessionOperationId()
    logVoiceDiag('send.start', `session=${sessionId.slice(0, 24)} fence=${String(fence)}`)

    const result = await requestStructuredAgentSessionMutation({
      client,
      method: 'agentSession.send',
      fingerprintMethod: 'agentSession.send',
      sessionId,
      expectedRuntimeFence: fence,
      fields: { body },
      clientOperationId
    })
    const delivery = mobileStructuredSendDelivery(result)
    if (delivery.outcome === 'accepted' || delivery.outcome === 'queued') {
      logVoiceDiag('send.ok', `outcome=${delivery.outcome} fence=${String(fence)}`)
      return { ok: true }
    }

    tracker.stopListening()
    const detail = formatStructuredSendErrorDetail({
      result,
      fence,
      deliveryError: delivery.error
    })
    logVoiceDiag('send.err', detail)
    return { ok: false, error: detail }
  }

  return {
    sessionId,
    supportsRawAudio: true,

    beginListeningForReply(): void {
      tracker.beginListening()
    },

    stopListeningForReply(): void {
      tracker.stopListening()
    },

    sendMessage(text: string): Promise<{ ok: boolean; error?: string }> {
      return sendTextInternal(text)
    },

    async sendAudioMessage(audio: VoiceAudioAttachmentPayload): Promise<SendVoiceAudioResult> {
      if (disposed || audio.isCancelled?.()) {
        tracker.stopListening()
        return { ok: false, cancelled: true }
      }
      let uploadedPath: string
      let uploadedBytes = 0
      logVoiceDiag(
        'upload.start',
        `file=${audio.fileName} dur=${audio.durationMs}ms b64Len=${audio.base64.length}`
      )
      try {
        const committed = await uploadMobileAgentSessionAttachment(client, {
          sessionId,
          name: audio.fileName,
          base64: audio.base64
        })
        if (!committed.path || committed.path.trim().length === 0 || committed.byteLength <= 0) {
          tracker.stopListening()
          const msg = `[附件上传] 服务端返回空文件或无效路径 (bytes=${committed.byteLength})`
          logVoiceDiag('upload.err', msg)
          return { ok: false, error: msg }
        }
        uploadedPath = committed.path
        uploadedBytes = committed.byteLength
        logVoiceDiag('upload.ok', `bytes=${committed.byteLength} name=${committed.name}`)
      } catch (error) {
        tracker.stopListening()
        if (disposed || audio.isCancelled?.()) {
          return { ok: false, cancelled: true }
        }
        const detail = error instanceof Error ? error.message : String(error)
        const formatted = `[附件上传] ${detail}`
        logVoiceDiag('upload.err', formatted)
        return { ok: false, error: formatted }
      }

      if (uploadSettleDelayMs > 0) {
        await waitMs(uploadSettleDelayMs)
        logVoiceDiag('upload.settled', `delay=${uploadSettleDelayMs}ms`)
      }

      if (disposed || audio.isCancelled?.()) {
        tracker.stopListening()
        return { ok: false, cancelled: true }
      }

      const promptText = formatRawAudioVoicePrompt(uploadedPath, audio.durationMs, uploadedBytes)
      const sendRes = await sendTextInternal(promptText)
      if (!sendRes.ok) {
        return { ok: false, error: sendRes.error }
      }
      return { ok: true, uploadedPath }
    },

    dispose(): void {
      disposed = true
      clearReconnectTimer()
      stopStateWatch()
      unsubscribe()
      tracker.dispose()
      hold.release()
    }
  }
}

export function subscribeWorktreeVoiceChatTargets(args: {
  client: RpcClient
  worktreeId: string
  onUpdate: (snapshot: SessionTargetsSnapshot) => void
}): () => void {
  const { client, worktreeId, onUpdate } = args
  let stopped = false
  const scope = `id:${worktreeId}`
  const deltaDecoder = createSessionTabsTabDeltaDecoder()

  const deliverSnapshot = (raw: unknown): void => {
    if (stopped || !raw || typeof raw !== 'object') {
      return
    }
    if (!Array.isArray((raw as { tabs?: unknown }).tabs)) {
      return
    }
    onUpdate(extractSessionTargetsFromTabsPayload(raw))
  }

  const refreshFromList = (): void => {
    if (stopped) {
      return
    }
    void sessionTabsListRead
      .request(client, { worktree: scope })
      .then((response) => {
        if (!stopped && response.ok) {
          deliverSnapshot(response.result)
        }
      })
      .catch((err: unknown) => {
        logVoiceDiag('tabs.read.err', err instanceof Error ? err.message : String(err))
      })
  }

  refreshFromList()

  const unsubscribe = client.subscribe('session.tabs.subscribe', { worktree: scope }, (raw) => {
    if (stopped || !raw || typeof raw !== 'object') {
      return
    }
    const event = raw as { type?: unknown; tabs?: unknown; tabsDelta?: unknown }
    if (event.type === 'error' || event.type === 'end') {
      refreshFromList()
      return
    }
    const decoded = deltaDecoder.decode(raw)
    if (!decoded.ok) {
      refreshFromList()
      return
    }
    deliverSnapshot(decoded.result)
  })

  const stopStateWatch = client.onStateChange((connState) => {
    if (!stopped && connState === 'connected') {
      refreshFromList()
    }
  })

  return () => {
    stopped = true
    stopStateWatch()
    unsubscribe()
  }
}
