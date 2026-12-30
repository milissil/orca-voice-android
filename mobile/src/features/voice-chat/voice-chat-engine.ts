import type {
  AudioFocusChangedEvent,
  BackgroundServiceStateEvent,
  FloatingBubbleAction,
  RecorderErrorEvent,
  RecorderLevelEvent,
  WebMessageSpeakRequestEvent
} from '../../../modules/orca-voice-chat/src/index'
import type { VoiceChatRecorderCoordinator } from './audio/voice-chat-recorder-coordinator'
import { formatFriendlyVoiceError, logVoiceDiag } from './diagnostics/voice-chat-diagnostics'
import {
  isSilentNoReplyToken,
  type LatestAssistantReplyMeta,
  type TurnActivityHeartbeat
} from './session/structured-reply-tracker'
import {
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE,
  type VoiceChatSessionChannel
} from './session/voice-chat-session-bridge'
import { SessionSwitchSpeechTracker } from './session/voice-chat-session-switch-tracker'
import { DEFAULT_VOICE_CHAT_SETTINGS } from './settings'
import type { VoiceCaptureMode, VoiceChatSettings } from './types'
import {
  applyAppLifecycleTransition,
  applyAudioFocusTransition,
  applyBackgroundServiceStateEvent,
  applyChannelSwitchTransition,
  dispatchFloatingBubbleAction,
  QuickOrbHoldCoordinator,
  startNativeBackgroundCallServiceIfReady,
  updateRunningBackgroundServiceMode,
  verifyMicrophonePermissionForEnable
} from './voice-chat-bg-service-helper'
import {
  createVoiceEngineCoordinators,
  runQuickOrbHoldBegin,
  shouldHoldVoiceKeepAwake
} from './voice-chat-engine-helpers'
import {
  INITIAL_ENGINE_SNAPSHOT,
  VOICE_INTERRUPT_RESTART_DELAY_MS,
  type VoiceChatEngineDeps,
  type VoiceChatEngineSnapshot
} from './voice-chat-engine-types'
import type { VoiceChatReplyCoordinator } from './voice-chat-reply-coordinator'

export * from './voice-chat-engine-types'
export type { VoiceChatRecorderDriver } from './audio/voice-audio-delivery'

/** Raw-audio voice chat facade coordinating native recording/VAD, background call service, and TTS playback. */
export class VoiceChatEngine {
  private readonly deps: VoiceChatEngineDeps
  private readonly recorder: VoiceChatRecorderCoordinator
  private readonly reply: VoiceChatReplyCoordinator

  private settings: VoiceChatSettings = DEFAULT_VOICE_CHAT_SETTINGS
  private channel: VoiceChatSessionChannel | null = null
  private snapshot: VoiceChatEngineSnapshot = { ...INITIAL_ENGINE_SNAPSHOT }
  private onSnapshotListener: ((snapshot: VoiceChatEngineSnapshot) => void) | null = null
  private botDisplayName = '助手'
  private bgServiceSyncSeq = 0
  private bgServiceFailedSeq = -1
  private keepAwakeActive = false
  private enablingInFlight: Promise<boolean> | null = null
  private readonly quickOrbHold = new QuickOrbHoldCoordinator()
  private readonly switchSpeech = new SessionSwitchSpeechTracker()
  private disposed = false

  constructor(deps: VoiceChatEngineDeps) {
    this.deps = deps
    this.onSnapshotListener = deps.onSnapshot ?? null
    const { recorder, reply } = createVoiceEngineCoordinators({
      deps,
      getSnapshot: () => this.snapshot,
      getSettings: () => this.settings,
      getChannel: () => this.channel,
      isDisposed: () => this.disposed,
      patch: (delta) => this.patch(delta),
      patchSilent: (delta) => this.patchSilent(delta),
      failWith: (message) => this.failWith(message)
    })
    this.recorder = recorder
    this.reply = reply
  }

  setOnSnapshot(listener: ((snapshot: VoiceChatEngineSnapshot) => void) | null): void {
    this.onSnapshotListener = listener
  }
  getSnapshot(): VoiceChatEngineSnapshot {
    return this.snapshot
  }
  getSettings(): VoiceChatSettings {
    return this.settings
  }
  getActiveTtsVoice(): string {
    return this.reply.getActiveVoiceOverride() ?? this.settings.edgeVoice
  }
  setBotDisplayName(name: string): void {
    this.botDisplayName = name.trim() || '助手'
  }

  setUiMetersVisible(visible: boolean): void {
    this.recorder.setUiMetersVisible(visible)
  }

  setSettings(next: VoiceChatSettings): void {
    const prevMode = this.settings.captureMode
    const prevBg = this.settings.backgroundFloatingCallEnabled
    this.settings = next
    this.recorder.applySettings(prevMode, next)
    this.syncKeepAwake()
    if (
      this.snapshot.enabled &&
      (prevMode !== next.captureMode || prevBg !== next.backgroundFloatingCallEnabled)
    ) {
      updateRunningBackgroundServiceMode({
        driver: this.deps.getNativeDriver(),
        snapshot: this.snapshot,
        prevMode,
        next
      })
      void this.syncBackgroundCallService()
    }
  }

  setChannel(next: VoiceChatSessionChannel | null): void {
    const prev = this.channel
    this.channel = next
    const { switchedBetweenSessions } = this.switchSpeech.recordChannelSwitch({
      prevSessionId: prev?.sessionId ?? null,
      nextSessionId: next?.sessionId ?? null,
      enabled: this.snapshot.enabled
    })
    applyChannelSwitchTransition({
      prev,
      next,
      switchedBetweenSessions,
      snapshot: this.snapshot,
      clearFailedAudio: () => this.recorder.clearFailedAudio(),
      cancelActiveCapture: () => this.recorder.cancelActiveCapture(),
      resetReplyAll: () => this.reply.resetAll(),
      clearReplyTimeout: () => this.reply.clearReplyTimeout(),
      stopPlayback: () => this.deps.playbackQueue.stopAll(),
      clearPendingSwitchSpeech: () => this.switchSpeech.clearPending(),
      patch: (delta) => this.patch(delta),
      failWith: (message) => this.failWith(message),
      scheduleListen: (ms) => this.recorder.scheduleListen(ms)
    })
  }

  private syncKeepAwake(): void {
    const shouldKeepAwake = shouldHoldVoiceKeepAwake(this.disposed, this.snapshot, this.settings)
    if (shouldKeepAwake !== this.keepAwakeActive) {
      this.keepAwakeActive = shouldKeepAwake
      this.deps.onKeepAwakeChange?.(shouldKeepAwake)
    }
  }

  private patch(delta: Partial<VoiceChatEngineSnapshot>): void {
    if (!this.disposed) {
      this.snapshot = { ...this.snapshot, ...delta }
      this.syncKeepAwake()
      this.onSnapshotListener?.(this.snapshot)
    }
  }

  private patchSilent(delta: Partial<VoiceChatEngineSnapshot>): void {
    if (!this.disposed) {
      this.snapshot = { ...this.snapshot, ...delta }
    }
  }

  private failWith(errorMessage: string, extra?: Partial<VoiceChatEngineSnapshot>): void {
    const friendly = formatFriendlyVoiceError(errorMessage) ?? errorMessage
    this.patch({
      ...extra,
      state: 'error',
      recorderPhase: 'idle',
      captureDurationMs: 0,
      errorMessage: friendly
    })
  }

  private preservedFields(): Pick<VoiceChatEngineSnapshot, 'lastSentSummary' | 'lastReplyText'> {
    return {
      lastSentSummary: this.snapshot.lastSentSummary,
      lastReplyText: this.snapshot.lastReplyText
    }
  }

  async toggleEnabled(): Promise<void> {
    if (this.snapshot.enabled) {
      this.stopVoiceChat()
      return
    }
    await this.enableVoiceChat()
  }

  async startInMode(mode: VoiceCaptureMode): Promise<void> {
    if (this.settings.captureMode !== mode) {
      this.setSettings({
        ...this.settings,
        captureMode: mode,
        ...(mode === 'manual' || mode === 'ptt' ? { preferredSendMode: mode } : {})
      })
    }
    if (!this.snapshot.enabled) {
      await this.enableVoiceChat()
    }
  }

  private enableVoiceChat(options?: { immediateCapture?: boolean }): Promise<boolean> {
    if (this.enablingInFlight) {
      return this.enablingInFlight
    }
    const run = (async (): Promise<boolean> => {
      const ok = await verifyMicrophonePermissionForEnable({
        isPlatformSupported: () => this.deps.isPlatformSupported(),
        driver: this.deps.getNativeDriver(),
        isDisposed: () => this.disposed,
        failWith: (message, extra) => this.failWith(message, extra)
      })
      if (!ok) {
        return false
      }
      this.recorder.resetAll(true)
      this.reply.resetAll()
      this.switchSpeech.onEnable(this.channel?.sessionId ?? null)
      this.patch({
        ...INITIAL_ENGINE_SNAPSHOT,
        ...this.preservedFields(),
        enabled: true,
        state: 'listening',
        callStartedAtMs: Date.now()
      })
      if (this.channel && !this.channel.supportsRawAudio) {
        this.failWith(RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE)
        return false
      }
      void this.syncBackgroundCallService()
      if (options?.immediateCapture) {
        this.recorder.beginHoldToTalk()
      } else {
        this.recorder.scheduleListen(120)
      }
      return true
    })().finally(() => {
      this.enablingInFlight = null
    })
    this.enablingInFlight = run
    return run
  }

  /** In-place quick hold-to-talk from long-pressing the collapsed orb (interrupts active TTS first). */
  beginQuickOrbHold(): Promise<boolean> {
    return runQuickOrbHoldBegin({
      quickOrbHold: this.quickOrbHold,
      isDisposed: () => this.disposed,
      getSnapshot: () => this.snapshot,
      isPlaybackBusy: () => this.deps.playbackQueue.isBusy(),
      stopPlayback: () => this.deps.playbackQueue.stopAll(),
      getChannel: () => this.channel,
      recorder: this.recorder,
      reply: this.reply,
      enableForImmediateCapture: () => this.enableVoiceChat({ immediateCapture: true })
    })
  }

  commitQuickOrbHold(): void {
    this.quickOrbHold.commit(() => this.recorder.commitHoldToTalk())
  }

  cancelQuickOrbHold(): void {
    this.quickOrbHold.cancel(() => this.recorder.cancelHoldToTalk())
  }

  private stopBackgroundServiceInternal(): void {
    this.bgServiceSyncSeq += 1
    const wasActive = this.snapshot.backgroundCallActive
    this.deps.getNativeDriver()?.stopBackgroundCallService?.()
    if (wasActive) {
      this.patch({ backgroundCallActive: false, audioFocusPaused: 'none' })
      this.deps.onBackgroundCallActiveChange?.(false)
    }
  }

  async syncBackgroundCallService(): Promise<void> {
    const driver = this.deps.getNativeDriver()
    const shouldRun =
      this.snapshot.enabled && !this.disposed && this.settings.backgroundFloatingCallEnabled

    if (!shouldRun || !driver) {
      this.stopBackgroundServiceInternal()
      return
    }
    const seq = ++this.bgServiceSyncSeq
    const res = await startNativeBackgroundCallServiceIfReady({
      driver,
      snapshot: this.snapshot,
      captureMode: this.settings.captureMode,
      botDisplayName: this.botDisplayName,
      getAppState: () => this.deps.getAppState(),
      isStale: () =>
        this.disposed ||
        seq !== this.bgServiceSyncSeq ||
        seq === this.bgServiceFailedSeq ||
        !this.snapshot.enabled
    })
    if (res.kind === 'started') {
      this.patch({ backgroundCallActive: true })
      this.deps.onBackgroundCallActiveChange?.(true)
    } else if (res.kind === 'error') {
      this.patch({ errorMessage: `[后台悬浮服务] ${res.message}` })
    }
  }

  stopVoiceChat(): void {
    this.recorder.resetAll(true)
    this.reply.resetAll()
    this.channel?.stopListeningForReply()
    this.switchSpeech.onStop()
    const driver = this.deps.getNativeDriver()
    driver?.stopRecorder()
    this.deps.playbackQueue.stopAll()
    this.bgServiceSyncSeq += 1
    driver?.stopBackgroundCallService?.()
    driver?.cleanupAudioCache()
    this.deps.onBackgroundCallActiveChange?.(false)
    this.patch({ ...INITIAL_ENGINE_SNAPSHOT, ...this.preservedFields() })
  }

  interruptAndListen(): void {
    if (!this.snapshot.enabled) {
      return
    }
    this.recorder.cancelActiveCapture()
    this.reply.resetAll()
    this.channel?.stopListeningForReply()
    this.deps.playbackQueue.stopAll()
    this.patch({
      isPreviewing: false,
      audioFocusPaused: 'none',
      speakingText: '',
      errorMessage: null,
      recorderPhase: 'idle',
      captureDurationMs: 0
    })
    this.recorder.scheduleListen(VOICE_INTERRUPT_RESTART_DELAY_MS)
  }

  handleAudioFocusLost(reason: string): void {
    this.handleAudioFocusChange({
      state: reason.includes('transient') ? 'loss_transient' : 'loss',
      reason
    })
  }

  handleAudioFocusChange(event: AudioFocusChangedEvent): void {
    if (!this.snapshot.enabled || this.disposed) {
      return
    }
    applyAudioFocusTransition({
      event,
      snapshot: this.snapshot,
      patch: (delta) => this.patch(delta),
      scheduleListen: (ms) => this.recorder.scheduleListen(ms),
      handleBackgroundOrFocusLoss: (r) => this.recorder.handleBackgroundOrFocusLoss(r),
      clearReplyTimeout: () => this.reply.clearReplyTimeout(),
      stopPlayback: () => this.deps.playbackQueue.stopAll()
    })
  }

  resumeFromAudioFocusPause(): void {
    if (!this.snapshot.enabled || this.disposed) {
      return
    }
    logVoiceDiag('audio.focus.resume', 'user_tap')
    if (this.snapshot.backgroundCallActive) {
      this.deps.getNativeDriver()?.reacquireCallAudioFocus?.()
    }
    this.patch({ audioFocusPaused: 'none', errorMessage: null })
    if (!this.snapshot.muted) {
      this.recorder.scheduleListen(150)
    }
  }

  handleFloatingBubbleAction(action: FloatingBubbleAction): void {
    if (this.disposed) {
      return
    }
    dispatchFloatingBubbleAction(action, {
      isFocusPaused: () => this.snapshot.audioFocusPaused !== 'none',
      stopVoiceChat: () => this.stopVoiceChat(),
      resumeFromAudioFocusPause: () => this.resumeFromAudioFocusPause(),
      toggleMute: () => this.toggleMute(),
      replayLastReply: () => this.replayLastReply(),
      beginQuickOrbHold: () => void this.beginQuickOrbHold(),
      commitQuickOrbHold: () => this.commitQuickOrbHold(),
      cancelQuickOrbHold: () => this.cancelQuickOrbHold()
    })
  }

  handleBackgroundServiceState(event: BackgroundServiceStateEvent): void {
    if (this.disposed) {
      return
    }
    applyBackgroundServiceStateEvent({
      event,
      snapshot: this.snapshot,
      onStartupFailed: () => {
        this.bgServiceFailedSeq = this.bgServiceSyncSeq
      },
      patch: (delta) => this.patch(delta),
      onBackgroundCallActiveChange: (active) => this.deps.onBackgroundCallActiveChange?.(active)
    })
  }

  handleAppStateChange(nextAppState: string): void {
    if (!this.snapshot.enabled || this.disposed) {
      return
    }
    applyAppLifecycleTransition({
      nextAppState,
      snapshot: this.snapshot,
      driver: this.deps.getNativeDriver(),
      patch: (delta) => this.patch(delta),
      handleBackgroundOrFocusLoss: (r) => this.recorder.handleBackgroundOrFocusLoss(r),
      clearReplyTimeout: () => this.reply.clearReplyTimeout(),
      armReplyTimeout: (ms) => this.reply.armReplyTimeout(ms),
      handleForegroundActive: () => this.recorder.handleForegroundActive(),
      syncBackgroundCallService: () => void this.syncBackgroundCallService(),
      syncLevelProfile: () => this.recorder.syncNativeLevelProfile()
    })
  }

  toggleMute = (): void => this.recorder.toggleMute()
  forceStartCapture = (): void => this.recorder.forceStartCapture()
  finishCurrentUtterance = (): void => this.recorder.finishCurrentUtterance()
  cancelCurrentUtterance = (): void => this.recorder.cancelCurrentUtterance()
  beginHoldToTalk = (): boolean => this.recorder.beginHoldToTalk()
  commitHoldToTalk = (): void => this.recorder.commitHoldToTalk()
  cancelHoldToTalk = (): void => this.recorder.cancelHoldToTalk()
  retryLastFailedAudio = (): void => this.recorder.retryLastFailedAudio()
  handleRecorderLevel = (e: RecorderLevelEvent): void => this.recorder.handleRecorderLevel(e)
  handleRecorderMaxDuration = (): void => this.recorder.handleRecorderMaxDuration()
  handleRecorderError = (e: RecorderErrorEvent): void => this.recorder.handleRecorderError(e)

  previewVoice = (overrideVoiceId?: string): void => this.reply.previewVoice(overrideVoiceId)
  replayLastReply = (): void => this.reply.replayText(this.snapshot.lastReplyText)
  handleWebMessageSpeakRequest(event: WebMessageSpeakRequestEvent): void {
    if (this.disposed) {
      return
    }
    if (
      this.snapshot.speakingMessageId &&
      event.messageId &&
      this.snapshot.speakingMessageId === event.messageId
    ) {
      this.reply.stopSpecificMessage()
      return
    }
    this.reply.speakSpecificMessage(
      event.messageId || `msg-${Date.now()}`,
      event.text,
      event.isAudioRef
    )
  }
  stopSpeakingMessage = (): void => this.reply.stopSpecificMessage()
  clearMessageSpeakNotice(): void {
    if (this.snapshot.messageSpeakNotice !== null && !this.disposed) {
      this.patch({ messageSpeakNotice: null })
    }
  }
  handleAssistantText = (fullText: string): void => this.reply.handleAssistantText(fullText)
  handleTurnComplete = (finalText: string): void => this.reply.handleTurnComplete(finalText)
  handleTurnActivity = (activity: TurnActivityHeartbeat): void =>
    this.reply.handleTurnActivity(activity)
  handleTtsFallback = (reason?: string): void => this.reply.handleTtsFallback(reason)
  handlePlaybackIdle = (): void => this.reply.finishPlaybackCycle()
  handlePlaybackError = (message: string): void => this.reply.handlePlaybackError(message)
  handleSpeakingSentence = (sentence: string, providerId: string, usedFallback: boolean): void =>
    this.reply.handleSpeakingSentence(sentence, providerId, usedFallback)

  handleInitialSnapshotProcessed(): void {
    this.switchSpeech.clearPendingForSession(this.channel?.sessionId ?? null)
  }

  handleLatestAssistantReply(text: string, meta?: LatestAssistantReplyMeta): void {
    const clean = text.trim()
    if (!clean || isSilentNoReplyToken(clean) || this.disposed) {
      return
    }
    if (clean !== this.snapshot.lastReplyText) {
      this.patch({ lastReplyText: clean })
    }
    const shouldSpeak = this.switchSpeech.observeAssistantReply({
      sessionId: this.channel?.sessionId ?? null,
      text: clean,
      meta,
      enabled: this.snapshot.enabled,
      canAutoSpeakNow:
        this.snapshot.enabled &&
        this.snapshot.audioFocusPaused === 'none' &&
        this.snapshot.recorderPhase !== 'capturing' &&
        this.snapshot.state !== 'sending'
    })
    if (shouldSpeak) {
      this.reply.speakUnreadSwitchReply(clean)
    }
  }

  handleChannelError(message: string): void {
    if (this.snapshot.enabled && !this.disposed) {
      this.patch({ errorMessage: formatFriendlyVoiceError(message) ?? message })
    }
  }

  dispose(): void {
    this.disposed = true
    this.recorder.resetAll(true)
    this.reply.clearReplyTimeout()
    this.channel?.stopListeningForReply()
    this.switchSpeech.dispose()
    const driver = this.deps.getNativeDriver()
    driver?.stopRecorder()
    this.deps.playbackQueue.dispose()
    driver?.stopBackgroundCallService?.()
    driver?.cleanupAudioCache()
    this.deps.onBackgroundCallActiveChange?.(false)
    if (this.keepAwakeActive) {
      this.keepAwakeActive = false
      this.deps.onKeepAwakeChange?.(false)
    }
  }
}
