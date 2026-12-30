import { previewSampleText, type VoiceChatRecorderDriver } from './audio/voice-audio-delivery'
import { formatFriendlyVoiceError, logVoiceDiag } from './diagnostics/voice-chat-diagnostics'
import {
  isSilentNoReplyToken,
  type TurnActivityHeartbeat
} from './session/structured-reply-tracker'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import { StreamingSentenceSplitter } from './tts/speech-text-cleaner'
import type { TtsPlaybackQueue } from './tts/tts-playback-queue'
import {
  VOICE_ECHO_GUARD_COOLDOWN_MS,
  VOICE_REPLY_WAIT_TIMEOUT_MS,
  type VoiceChatEngineSnapshot
} from './voice-chat-engine-types'
import { classifyExtractedMessageText } from './webview/message-action-voice-bridge'

export const STREAM_STALL_TIMEOUT_MS = 60_000
export const TOOL_RUN_WATCHDOG_CEILING_MS = 180_000
export const STREAM_STALL_ERROR_TEXT = '流式回复响应中断，已恢复聆听'
export const REPLY_WAIT_TIMEOUT_ERROR_TEXT = '等待回复超时，已恢复聆听'

export function isStaleReplyWatchdogError(errorMessage: string | null): boolean {
  return errorMessage === STREAM_STALL_ERROR_TEXT || errorMessage === REPLY_WAIT_TIMEOUT_ERROR_TEXT
}

type ReplyCoordinatorHost = {
  isEnabled: () => boolean
  isDisposed: () => boolean
  getState: () => VoiceChatEngineSnapshot['state']
  getErrorMessage: () => string | null
  isAudioFocusPaused: () => boolean
  isActivelyCapturing: () => boolean
  isFinishingCapture: () => boolean
  getEdgeVoice: () => string
  getSpeakingMessageId: () => string | null
  getDriver: () => VoiceChatRecorderDriver | null
  getChannel: () => VoiceChatSessionChannel | null
  playbackQueue: Pick<TtsPlaybackQueue, 'enqueue' | 'stopAll' | 'isBusy' | 'dispose'>
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  scheduleListen: (delayMs: number, options?: { postPlayback?: boolean }) => void
  cancelActiveRecordingForPreview: () => void
}

/** Coordinates streaming assistant text splitting, TTS playback, voice preview, and reply timeout. */
export class VoiceChatReplyCoordinator {
  private readonly host: ReplyCoordinatorHost
  private readonly splitter = new StreamingSentenceSplitter()
  private replyTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private turnCompleted = false
  private previewing = false
  private previewVoiceOverride: string | null = null
  private resumeListenAfterPreview = false

  constructor(host: ReplyCoordinatorHost) {
    this.host = host
  }

  getActiveVoiceOverride(): string | null {
    return this.previewing ? this.previewVoiceOverride : null
  }

  clearReplyTimeout(): void {
    if (this.replyTimeoutTimer !== null) {
      clearTimeout(this.replyTimeoutTimer)
      this.replyTimeoutTimer = null
    }
  }

  resetForNewTurn(): void {
    this.clearReplyTimeout()
    this.splitter.reset()
    this.turnCompleted = false
  }

  resetAll(): void {
    this.clearReplyTimeout()
    this.splitter.reset()
    this.turnCompleted = false
    this.previewing = false
    this.previewVoiceOverride = null
    this.resumeListenAfterPreview = false
  }

  clearPreviewFlags(): void {
    this.previewing = false
    this.previewVoiceOverride = null
    this.resumeListenAfterPreview = false
  }

  armReplyTimeout(timeoutMs: number = VOICE_REPLY_WAIT_TIMEOUT_MS): void {
    this.clearReplyTimeout()
    this.replyTimeoutTimer = setTimeout(() => {
      this.replyTimeoutTimer = null
      const state = this.host.getState()
      if (this.host.isEnabled() && (state === 'waiting_reply' || state === 'speaking')) {
        this.host.getChannel()?.stopListeningForReply()
        this.splitter.reset()
        this.turnCompleted = false
        this.host.patch({
          errorMessage:
            state === 'speaking' ? STREAM_STALL_ERROR_TEXT : REPLY_WAIT_TIMEOUT_ERROR_TEXT
        })
        if (!this.host.playbackQueue.isBusy()) {
          this.host.scheduleListen(600)
        }
      }
    }, timeoutMs)
  }

  /** Resets or widens the reply watchdog whenever the active turn is still running or executing tools. */
  handleTurnActivity(activity: TurnActivityHeartbeat): void {
    if (
      !this.host.isEnabled() ||
      this.host.isDisposed() ||
      this.host.isActivelyCapturing() ||
      this.host.isAudioFocusPaused()
    ) {
      return
    }
    const state = this.host.getState()
    if (state !== 'waiting_reply' && state !== 'speaking') {
      return
    }
    if (activity.hasRunningTools) {
      this.armReplyTimeout(TOOL_RUN_WATCHDOG_CEILING_MS)
      return
    }
    if (activity.turnRunning) {
      this.armReplyTimeout(
        state === 'speaking' ? STREAM_STALL_TIMEOUT_MS : VOICE_REPLY_WAIT_TIMEOUT_MS
      )
    }
  }

  previewVoice(overrideVoiceId?: string): void {
    const driver = this.host.getDriver()
    if (!driver) {
      this.host.patch({ errorMessage: '当前平台暂不支持语音试听' })
      return
    }
    const shouldResume =
      this.host.isEnabled() &&
      this.host.getState() === 'listening' &&
      !this.host.isFinishingCapture()
    this.clearReplyTimeout()
    if (this.host.isEnabled()) {
      this.host.cancelActiveRecordingForPreview()
    }
    this.host.playbackQueue.stopAll()
    const targetVoice = overrideVoiceId?.trim() || this.host.getEdgeVoice()
    this.previewing = true
    this.previewVoiceOverride = overrideVoiceId?.trim() || null
    this.resumeListenAfterPreview = shouldResume
    this.host.patch({
      isPreviewing: true,
      fallbackNotice: null,
      errorMessage: null,
      ...(this.host.isEnabled() ? { recorderPhase: 'idle', captureDurationMs: 0 } : {})
    })
    const sample = previewSampleText(targetVoice)
    logVoiceDiag('tts.preview', `voice=${targetVoice}`)
    this.host.playbackQueue.enqueue([sample])
  }

  replayText(text: string): void {
    const clean = text.trim()
    if (!clean || isSilentNoReplyToken(clean)) {
      this.host.patch({ errorMessage: '当前会话暂无可重播的回复' })
      return
    }
    const driver = this.host.getDriver()
    if (!driver) {
      this.host.patch({ errorMessage: '当前平台暂不支持语音播报' })
      return
    }
    this.clearReplyTimeout()
    if (this.host.isEnabled()) {
      this.host.cancelActiveRecordingForPreview()
    }
    this.host.playbackQueue.stopAll()
    this.splitter.reset()
    const sentences = this.splitter.flush(clean)
    if (sentences.length === 0) {
      this.host.patch({ errorMessage: '最近一条回复不含可朗读文本' })
      return
    }
    logVoiceDiag('tts.replay', `sentences=${sentences.length} chars=${clean.length}`)
    if (this.host.isEnabled()) {
      this.previewing = false
      this.resumeListenAfterPreview = false
      this.turnCompleted = true
      this.host.patch({
        state: 'speaking',
        recorderPhase: 'idle',
        captureDurationMs: 0,
        fallbackNotice: null,
        errorMessage: null
      })
      this.host.playbackQueue.enqueue(sentences)
      return
    }
    this.previewing = true
    this.resumeListenAfterPreview = false
    this.host.patch({
      isPreviewing: true,
      fallbackNotice: null,
      errorMessage: null
    })
    this.host.playbackQueue.enqueue(sentences)
  }

  speakSpecificMessage(messageId: string, rawText: string, hintAudioRef = false): void {
    const classified = classifyExtractedMessageText(rawText)
    if (classified.kind === 'audio_ref' || (hintAudioRef && classified.kind === 'empty')) {
      this.host.patch({
        speakingMessageId: null,
        messageSpeakNotice: '这条消息是原声语音附件（.m4a），暂无文字可朗读'
      })
      return
    }
    if (classified.kind === 'empty') {
      this.host.patch({
        speakingMessageId: null,
        messageSpeakNotice: '该消息暂无可朗读的文字内容'
      })
      return
    }
    const driver = this.host.getDriver()
    if (!driver) {
      this.host.patch({
        speakingMessageId: null,
        messageSpeakNotice: '当前平台暂不支持语音播报'
      })
      return
    }
    this.clearReplyTimeout()
    const shouldResume =
      this.host.isEnabled() &&
      this.host.getState() === 'listening' &&
      !this.host.isFinishingCapture()
    if (this.host.isEnabled()) {
      this.host.cancelActiveRecordingForPreview()
    }
    this.host.playbackQueue.stopAll()
    this.splitter.reset()
    const sentences = this.splitter.flush(classified.cleanedText)
    if (sentences.length === 0) {
      this.host.patch({
        speakingMessageId: null,
        messageSpeakNotice: '该消息暂无可朗读的文字内容'
      })
      return
    }
    logVoiceDiag('tts.msg.speak', `id=${messageId.slice(0, 24)} sentences=${sentences.length}`)
    this.previewing = true
    this.previewVoiceOverride = null
    this.resumeListenAfterPreview = shouldResume
    this.host.patch({
      isPreviewing: true,
      speakingMessageId: messageId,
      messageSpeakNotice: null,
      fallbackNotice: null,
      errorMessage: null,
      ...(this.host.isEnabled() ? { recorderPhase: 'idle', captureDurationMs: 0 } : {})
    })
    this.host.playbackQueue.enqueue(sentences)
  }

  stopSpecificMessage(): void {
    const shouldResume = this.resumeListenAfterPreview
    this.previewing = false
    this.previewVoiceOverride = null
    this.resumeListenAfterPreview = false
    this.host.playbackQueue.stopAll()
    this.host.patch({
      speakingText: '',
      speakingMessageId: null,
      isPreviewing: false
    })
    if (this.host.isEnabled() && shouldResume) {
      this.host.scheduleListen(VOICE_ECHO_GUARD_COOLDOWN_MS, { postPlayback: true })
    }
  }

  /** Speaks the single latest unread assistant reply when switching from session A to session B. */
  speakUnreadSwitchReply(text: string): boolean {
    const clean = text.trim()
    if (
      !clean ||
      isSilentNoReplyToken(clean) ||
      !this.host.isEnabled() ||
      this.host.isDisposed() ||
      this.host.isActivelyCapturing() ||
      this.host.isAudioFocusPaused()
    ) {
      return false
    }
    const driver = this.host.getDriver()
    if (!driver) {
      return false
    }
    this.clearReplyTimeout()
    this.host.playbackQueue.stopAll()
    this.splitter.reset()
    const sentences = this.splitter.flush(clean)
    this.splitter.reset()
    if (sentences.length === 0) {
      return false
    }
    logVoiceDiag('tts.switch.unread', `sentences=${sentences.length} chars=${clean.length}`)
    this.previewing = false
    this.resumeListenAfterPreview = false
    this.turnCompleted = true
    this.speakSentences(sentences, true)
    return true
  }

  private speakSentences(sentences: readonly string[], clearStaleWatchdog = false): void {
    this.host.getDriver()?.stopRecorder()
    const shouldClearErr =
      clearStaleWatchdog || isStaleReplyWatchdogError(this.host.getErrorMessage())
    this.host.patch({
      state: 'speaking',
      recorderPhase: 'idle',
      captureDurationMs: 0,
      ...(shouldClearErr ? { errorMessage: null } : {})
    })
    this.host.playbackQueue.enqueue(sentences)
  }

  handleAssistantText(fullText: string): void {
    if (
      !this.host.isEnabled() ||
      this.host.isDisposed() ||
      this.host.isActivelyCapturing() ||
      this.host.isAudioFocusPaused() ||
      isSilentNoReplyToken(fullText)
    ) {
      return
    }
    if (fullText.trim().length > 0 && isStaleReplyWatchdogError(this.host.getErrorMessage())) {
      this.host.patch({ errorMessage: null })
    }
    this.armReplyTimeout(STREAM_STALL_TIMEOUT_MS)
    const sentences = this.splitter.pushFullText(fullText)
    if (sentences.length > 0) {
      this.speakSentences(sentences, true)
    }
  }

  handleTurnComplete(finalText: string): void {
    if (!this.host.isEnabled() || this.host.isDisposed()) {
      return
    }
    const cleanFinal = isSilentNoReplyToken(finalText) ? '' : finalText.trim()
    if (cleanFinal.length > 0) {
      const clearStale = isStaleReplyWatchdogError(this.host.getErrorMessage())
      this.host.patch({
        lastReplyText: cleanFinal,
        ...(clearStale ? { errorMessage: null } : {})
      })
    }
    if (this.host.isActivelyCapturing() || this.host.isAudioFocusPaused()) {
      this.splitter.reset()
      this.clearReplyTimeout()
      return
    }
    this.clearReplyTimeout()
    this.turnCompleted = true
    const remaining = cleanFinal.length > 0 ? this.splitter.flush(cleanFinal) : []
    this.splitter.reset()
    if (remaining.length > 0) {
      this.speakSentences(remaining, true)
      return
    }
    if (!this.host.playbackQueue.isBusy()) {
      this.turnCompleted = false
      this.host.scheduleListen(VOICE_ECHO_GUARD_COOLDOWN_MS, { postPlayback: true })
    }
  }

  handleSpeakingSentence(sentence: string, providerId: string, _usedFallback: boolean): void {
    // Do NOT overwrite fallbackNotice here: handleTtsFallback already recorded the exact primary error.
    const clearStale = isStaleReplyWatchdogError(this.host.getErrorMessage())
    this.host.patch({
      speakingText: sentence,
      activeProviderId: providerId,
      ...(clearStale ? { errorMessage: null } : {}),
      ...(this.host.isEnabled() && !this.previewing ? { state: 'speaking' } : {})
    })
  }

  handleTtsFallback(reason?: string): void {
    const clean = reason?.replace(/\s+/g, ' ').trim().slice(0, 96)
    const notice = clean ? `Edge 不可用 (${clean})，已降级系统语音` : 'Edge 不可用，已降级系统语音'
    logVoiceDiag('tts.fallback', clean ?? 'unknown')
    this.host.patch({ fallbackNotice: notice })
  }

  /** Records a per-sentence TTS error without prematurely restarting the mic while later queued sentences still play. */
  handlePlaybackError(errorMessage: string): void {
    const displayError = formatFriendlyVoiceError(errorMessage) ?? errorMessage
    logVoiceDiag('tts.ui.err', errorMessage)
    const showInCollapsedNotice =
      !this.host.isEnabled() || this.host.getSpeakingMessageId() !== null
    this.host.patch({
      errorMessage: displayError,
      ...(showInCollapsedNotice ? { messageSpeakNotice: displayError } : {})
    })
  }

  finishPlaybackCycle(errorMessage?: string): void {
    const displayError = formatFriendlyVoiceError(errorMessage)
    if (errorMessage) {
      logVoiceDiag('tts.ui.err', errorMessage)
    }
    const wasSpeakingMessage = this.host.getSpeakingMessageId() !== null
    if (this.previewing) {
      this.previewing = false
      this.previewVoiceOverride = null
      const shouldResume = this.resumeListenAfterPreview
      this.resumeListenAfterPreview = false
      this.host.patch({
        speakingText: '',
        speakingMessageId: null,
        isPreviewing: false,
        ...(displayError
          ? {
              errorMessage: displayError,
              ...(wasSpeakingMessage || !this.host.isEnabled()
                ? { messageSpeakNotice: displayError }
                : {})
            }
          : {})
      })
      if (this.host.isEnabled() && shouldResume) {
        this.host.scheduleListen(VOICE_ECHO_GUARD_COOLDOWN_MS + (displayError ? 300 : 0), {
          postPlayback: true
        })
      }
      return
    }
    this.host.patch(
      displayError
        ? { errorMessage: displayError, speakingText: '', speakingMessageId: null }
        : { speakingText: '', speakingMessageId: null }
    )
    if (this.host.isEnabled() && this.turnCompleted) {
      this.turnCompleted = false
      this.host.scheduleListen(VOICE_ECHO_GUARD_COOLDOWN_MS + (displayError ? 400 : 0), {
        postPlayback: true
      })
    }
  }
}
