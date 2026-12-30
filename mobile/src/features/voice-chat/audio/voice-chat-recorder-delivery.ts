import {
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE,
  type VoiceChatSessionChannel
} from '../session/voice-chat-session-bridge'
import type { VoiceChatEngineSnapshot } from '../voice-chat-engine-types'
import {
  deliverCapturedAudioTurn,
  retryFailedAudioDelivery,
  waitForAttachedSessionChannel,
  type FailedAudioRetryPayload,
  type VoiceChatRecorderDriver
} from './voice-audio-delivery'
import type { VadBufferValidationConfig } from './voice-vad'

export type RecorderDeliveryHost = {
  getDriver: () => VoiceChatRecorderDriver | null
  getChannel: () => VoiceChatSessionChannel | null
  isStale: () => boolean
  onBeforeAudioSend: (summary: string) => void
  onAudioSent: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  failWith: (message: string) => void
  scheduleListen: (delayMs: number) => void
  setLastFailedAudio: (payload: FailedAudioRetryPayload | null) => void
}

export async function runCommitCapturedAudioFlow(args: {
  host: RecorderDeliveryHost
  driver: VoiceChatRecorderDriver
  trimTrailingSilenceMs: number
  validation: VadBufferValidationConfig
}): Promise<void> {
  const { host, driver, trimTrailingSilenceMs, validation } = args
  const channel = await waitForAttachedSessionChannel({
    getChannel: () => host.getChannel(),
    isCancelled: () => host.isStale()
  })
  if (host.isStale()) {
    return
  }
  if (!channel || !channel.supportsRawAudio) {
    if (channel) {
      driver.stopRecorder()
    } else {
      driver.discardRecorderCapture()
      host.scheduleListen(2000)
    }
    host.failWith(
      channel
        ? RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE
        : '当前标签页尚未连上会话，请打开 Bot 或结构化对话后重试'
    )
    return
  }
  host.patch({
    state: 'sending',
    recorderPhase: 'idle',
    errorMessage: null,
    fallbackNotice: null
  })
  const outcome = await deliverCapturedAudioTurn({
    driver,
    channel,
    trimTrailingSilenceMs,
    validation,
    isCancelled: () => host.isStale(),
    onBeforeSend: (summary) => {
      host.setLastFailedAudio(null)
      host.onBeforeAudioSend(summary)
      host.patch({
        lastSentSummary: summary,
        captureDurationMs: 0,
        canRetryLastAudio: false
      })
    }
  })
  if (outcome.kind === 'too_short') {
    host.scheduleListen(200)
  } else if (outcome.kind === 'error') {
    const nextRetry = outcome.retryPayload ?? null
    host.setLastFailedAudio(nextRetry)
    host.patch({ canRetryLastAudio: nextRetry !== null })
    host.failWith(outcome.message)
    if (!nextRetry) {
      host.scheduleListen(outcome.retryDelayMs)
    }
  } else if (outcome.kind === 'sent') {
    host.setLastFailedAudio(null)
    host.patch({ state: 'waiting_reply', canRetryLastAudio: false })
    host.onAudioSent()
  }
}

export async function runRetryFailedAudioFlow(args: {
  host: RecorderDeliveryHost
  cached: FailedAudioRetryPayload
  channel: VoiceChatSessionChannel
}): Promise<void> {
  const { host, cached, channel } = args
  host.getDriver()?.stopRecorder()
  host.onBeforeAudioSend(cached.summary)
  host.patch({
    state: 'sending',
    recorderPhase: 'idle',
    errorMessage: null,
    fallbackNotice: null,
    lastSentSummary: cached.summary
  })
  const res = await retryFailedAudioDelivery({
    cached,
    channel,
    driver: host.getDriver(),
    isCancelled: () => host.isStale()
  })
  if (res.ok) {
    host.setLastFailedAudio(null)
    host.patch({ state: 'waiting_reply', canRetryLastAudio: false })
    host.onAudioSent()
  } else if (!res.cancelled) {
    host.failWith(res.error)
  }
}
