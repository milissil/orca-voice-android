import type { NativeChatMessage } from '../../../../../src/shared/native-chat/native-chat-types'
import type { NativeChatTranscriptFrame } from '../../../../../src/shared/native-chat/transcript/streaming/native-chat-transcript-frames'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { sendMobileNativeChatMessageWithOutcome } from '../../../session/native-chat/composer/delivery/mobile-native-chat-send'
import { keepMobileNativeChatStreamOpen } from '../../../session/native-chat/transcript/ingestion/mobile-native-chat-stream-keeper'
import { REPLY_SETTLE_TIMEOUT_MS } from './structured-reply-tracker'
import type {
  SendVoiceAudioResult,
  VoiceChatReplyCallbacks,
  VoiceChatSessionChannel
} from './voice-chat-session-bridge'

const TERMINAL_HISTORY_SKEW_GUARD_MS = 2000

export const RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE =
  '原声直传目前支持 Bot 与结构化对话，请切回 Bot 聊天使用'

function extractTextFromNativeMessage(message: NativeChatMessage): string {
  if (message.role !== 'assistant') {
    return ''
  }
  const parts: string[] = []
  for (const block of message.blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

export function createTerminalVoiceChatChannel(args: {
  client: RpcClient
  terminalHandle: string
  agent: string | null
  nativeSessionId: string | null
  transcriptPath: string | null
  callbacks: VoiceChatReplyCallbacks
}): VoiceChatSessionChannel {
  const { client, terminalHandle, agent, nativeSessionId, transcriptPath, callbacks } = args
  let disposed = false
  let heldMessages: NativeChatMessage[] = []
  let awaitingReply = false
  let sendStartedAtMs: number | null = null
  let baselineIds = new Set<string>()
  let baselineLengths = new Map<string, number>()
  let lastReplyText = ''
  let lastKnownAssistantReply = ''
  let settleTimer: ReturnType<typeof setTimeout> | null = null

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  const captureBaseline = (): void => {
    baselineIds = new Set(heldMessages.map((m) => m.id))
    baselineLengths = new Map(
      heldMessages
        .filter((m) => m.role === 'assistant')
        .map((m) => [m.id, extractTextFromNativeMessage(m).length])
    )
  }

  const notifyLatestAssistant = (): void => {
    if (!callbacks.onLatestAssistantReply) {
      return
    }
    for (let i = heldMessages.length - 1; i >= 0; i -= 1) {
      const msg = heldMessages[i]
      if (!msg || msg.role !== 'assistant') {
        continue
      }
      const text = extractTextFromNativeMessage(msg).trim()
      if (text.length > 0) {
        if (text !== lastKnownAssistantReply) {
          lastKnownAssistantReply = text
          callbacks.onLatestAssistantReply(text)
        }
        return
      }
    }
  }

  const computeReply = (): string => {
    const parts: string[] = []
    for (const msg of heldMessages) {
      if (msg.role !== 'assistant') {
        continue
      }
      const text = extractTextFromNativeMessage(msg)
      const prevLen = baselineLengths.get(msg.id)
      const isNew = !baselineIds.has(msg.id)
      const grew = prevLen !== undefined && text.length > prevLen
      if (!isNew && !grew) {
        continue
      }
      if (text.trim().length > 0) {
        parts.push(isNew ? text : text.slice(prevLen ?? 0))
      }
    }
    return parts.join('\n').trim()
  }

  let stopStream = (): void => {}
  if (agent && nativeSessionId) {
    stopStream = keepMobileNativeChatStreamOpen({
      client,
      agent,
      sessionId: nativeSessionId,
      transcriptPath,
      limit: 40,
      heldRows: () => heldMessages,
      onFrame: (raw) => {
        if (disposed || !raw || typeof raw !== 'object') {
          return
        }
        const frame = raw as Partial<NativeChatTranscriptFrame> & {
          messages?: NativeChatMessage[]
        }
        if (Array.isArray(frame.messages)) {
          if (frame.type === 'snapshot' || frame.type === 'replacement') {
            heldMessages = [...frame.messages]
            if (awaitingReply && sendStartedAtMs !== null) {
              for (const msg of heldMessages) {
                if (
                  msg.timestamp !== null &&
                  msg.timestamp < sendStartedAtMs - TERMINAL_HISTORY_SKEW_GUARD_MS
                ) {
                  baselineIds.add(msg.id)
                  if (msg.role === 'assistant') {
                    baselineLengths.set(msg.id, extractTextFromNativeMessage(msg).length)
                  }
                }
              }
            }
          } else {
            const map = new Map<string, NativeChatMessage>()
            for (const existing of heldMessages) {
              map.set(existing.id, existing)
            }
            for (const incoming of frame.messages) {
              map.set(incoming.id, incoming)
            }
            heldMessages = [...map.values()]
          }
          notifyLatestAssistant()
        }
        if (!awaitingReply) {
          return
        }

        const lifecycle = 'lifecycle' in frame ? frame.lifecycle : undefined
        const text = computeReply()
        if (text.length > 0 && text !== lastReplyText) {
          lastReplyText = text
          callbacks.onAssistantText(text)
        }

        if (
          (lifecycle?.state === 'completed' || lifecycle?.state === 'interrupted') &&
          (text.length > 0 || lifecycle.state === 'interrupted')
        ) {
          awaitingReply = false
          clearSettleTimer()
          captureBaseline()
          callbacks.onTurnComplete(text)
          return
        }

        if (lifecycle?.state === 'working') {
          clearSettleTimer()
          return
        }

        if (text.length > 0) {
          clearSettleTimer()
          settleTimer = setTimeout(() => {
            settleTimer = null
            if (!awaitingReply || disposed) {
              return
            }
            const finalText = computeReply()
            awaitingReply = false
            captureBaseline()
            callbacks.onTurnComplete(finalText)
          }, REPLY_SETTLE_TIMEOUT_MS)
        }
      }
    })
  }

  return {
    supportsRawAudio: false,

    beginListeningForReply(): void {
      clearSettleTimer()
      captureBaseline()
      sendStartedAtMs = Date.now()
      lastReplyText = ''
      awaitingReply = true
    },

    stopListeningForReply(): void {
      awaitingReply = false
      clearSettleTimer()
      captureBaseline()
      lastReplyText = ''
    },

    async sendMessage(text: string): Promise<{ ok: boolean; error?: string }> {
      const outcome = await sendMobileNativeChatMessageWithOutcome({
        client,
        terminal: terminalHandle,
        text,
        enter: true
      })
      if (outcome === 'accepted') {
        if (!agent || !nativeSessionId) {
          awaitingReply = false
          callbacks.onTurnComplete('')
        }
        return { ok: true }
      }
      awaitingReply = false
      clearSettleTimer()
      return { ok: false, error: '发送到终端会话失败' }
    },

    async sendAudioMessage(): Promise<SendVoiceAudioResult> {
      awaitingReply = false
      clearSettleTimer()
      return { ok: false, error: RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE }
    },

    dispose(): void {
      disposed = true
      awaitingReply = false
      clearSettleTimer()
      stopStream()
    }
  }
}
