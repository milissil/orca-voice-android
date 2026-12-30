import type {
  RecorderErrorEvent,
  RecorderLevelEvent
} from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import { RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE } from '../session/voice-chat-session-bridge'
import type { VoiceChatSettings } from '../types'
import type { VoiceChatEngineSnapshot } from '../voice-chat-engine-types'
import {
  MicSilenceWatchdog,
  processRecorderLevelFrame,
  type FailedAudioRetryPayload
} from './voice-audio-delivery'
import { runCommitCapturedAudioFlow, runRetryFailedAudioFlow } from './voice-chat-recorder-delivery'
import {
  applyCaptureModeTransition,
  applyRecorderErrorRecovery,
  applyRecorderLevelPatch,
  buildMonitoringStartPatch,
  computeRecorderLevelIntervalMs,
  createInitialVoiceActivityDetector,
  createRecorderDeliveryHost,
  finalizeQueuedHoldCaptureStart,
  HOLD_BARGE_IN_PATCH,
  IDLE_SILENCE_METER_PATCH,
  invokeStartRecorderMonitoring,
  resolveRetryableAudioCache,
  tryBeginArmedRecorderCapture,
  type RecorderCoordinatorHost
} from './voice-chat-recorder-helpers'
import type { VoiceActivityDetector } from './voice-vad'

export type { RecorderCoordinatorHost }

/** Owns native microphone lifecycle, anti-noise VAD, mute, hold-to-talk capture, and failed-upload retry. */
export class VoiceChatRecorderCoordinator {
  private readonly host: RecorderCoordinatorHost
  private readonly vad: VoiceActivityDetector
  private readonly silenceWatchdog = new MicSilenceWatchdog()

  private lastFailedAudio: FailedAudioRetryPayload | null = null
  private turnToken = 0
  private monitoringActive = false
  private monitoringStarting = false
  private finishingCapture = false
  private pendingHoldCapture = false
  private pendingHoldRelease: 'commit' | 'cancel' | null = null
  private pendingResumeOnForeground = false
  private recorderRetries = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private uiMetersVisible = true

  constructor(host: RecorderCoordinatorHost) {
    this.host = host
    this.vad = createInitialVoiceActivityDetector(host.getSettings())
  }

  isFinishingCapture(): boolean {
    return this.finishingCapture
  }

  private needsContinuousMonitoring(): boolean {
    return this.host.getSettings().captureMode === 'hands_free'
  }

  setUiMetersVisible(visible: boolean): void {
    this.uiMetersVisible = visible
    this.syncNativeLevelProfile()
  }

  syncNativeLevelProfile(): void {
    const driver = this.host.getDriver()
    if (!driver?.setRecorderLevelProfile) {
      return
    }
    const intervalMs = computeRecorderLevelIntervalMs({
      isHandsFree: this.needsContinuousMonitoring(),
      inBackground: this.host.getAppState() === 'background',
      uiMetersVisible: this.uiMetersVisible
    })
    driver.setRecorderLevelProfile(intervalMs, true)
  }

  clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  clearFailedAudio(): void {
    this.lastFailedAudio = null
  }

  private resetInternalFlags(): void {
    this.turnToken += 1
    this.clearRestartTimer()
    this.monitoringActive = false
    this.monitoringStarting = false
    this.finishingCapture = false
    this.pendingHoldCapture = false
    this.pendingHoldRelease = null
    this.pendingResumeOnForeground = false
  }

  resetAll(clearFailedCache: boolean): void {
    this.resetInternalFlags()
    this.recorderRetries = 0
    this.vad.reset(true)
    this.silenceWatchdog.reset()
    if (clearFailedCache) {
      this.lastFailedAudio = null
    }
  }

  cancelActiveCapture(): void {
    this.resetInternalFlags()
    this.vad.reset(false)
    this.host.getDriver()?.stopRecorder()
  }

  private releaseIdleMicHardware(extraPatch?: Partial<VoiceChatEngineSnapshot>): void {
    this.turnToken += 1
    this.clearRestartTimer()
    this.monitoringActive = false
    this.monitoringStarting = false
    this.pendingResumeOnForeground = false
    this.vad.reset(false)
    this.silenceWatchdog.reset()
    this.host.getDriver()?.stopRecorder()
    this.host.patch({ ...IDLE_SILENCE_METER_PATCH, ...extraPatch })
  }

  applySettings(prevMode: VoiceChatSettings['captureMode'], next: VoiceChatSettings): void {
    this.vad.updateConfig({
      sensitivity: next.vadSensitivity,
      silenceTimeoutMs: next.silenceTimeoutMs,
      thresholdOffsetDb: next.vadThresholdOffsetDb
    })
    const snap = this.host.getSnapshot()
    if (prevMode !== next.captureMode && snap.enabled) {
      applyCaptureModeTransition({
        prevMode,
        nextMode: next.captureMode,
        snap,
        vad: this.vad,
        releaseIdleMicHardware: () => this.releaseIdleMicHardware(),
        scheduleListen: (ms) => this.scheduleListen(ms),
        patch: (d) => this.host.patch(d),
        syncNativeLevelProfile: () => this.syncNativeLevelProfile()
      })
    }
    const { startDb, holdDb, noiseFloorDb } = this.vad.getThresholds()
    this.host.patch({
      thresholdDb: snap.recorderPhase === 'capturing' ? holdDb : startDb,
      noiseFloorDb
    })
  }

  canOperateCapture(phase: 'armed' | 'capturing'): boolean {
    const s = this.host.getSnapshot()
    if (phase === 'armed' && !this.monitoringActive) {
      return false
    }
    return (
      s.enabled && s.state === 'listening' && s.recorderPhase === phase && !this.finishingCapture
    )
  }

  toggleMute(): void {
    const snap = this.host.getSnapshot()
    if (!snap.enabled) {
      return
    }
    if (snap.muted) {
      logVoiceDiag('mic.unmute', 'resuming')
      this.host.patch({ muted: false, errorMessage: null })
      if (!this.host.isPlaybackBusy() && snap.state !== 'sending') {
        this.scheduleListen(120)
      }
      return
    }
    logVoiceDiag('mic.mute', 'hardware_stop')
    this.pendingHoldCapture = false
    this.pendingHoldRelease = null
    this.releaseIdleMicHardware({ muted: true })
  }

  scheduleListen(delayMs: number, options?: { postPlayback?: boolean }): void {
    this.clearRestartTimer()
    const snap = this.host.getSnapshot()
    if (!snap.enabled || this.host.isDisposed()) {
      return
    }
    if (snap.muted || snap.audioFocusPaused !== 'none') {
      this.host.patch({ state: 'listening', recorderPhase: 'idle', captureDurationMs: 0 })
      return
    }
    // Zero-mic standby: in manual/ptt mode never open AudioRecord or run DSP while idle.
    if (!this.needsContinuousMonitoring()) {
      if (this.monitoringActive || this.monitoringStarting) {
        this.releaseIdleMicHardware({ state: 'listening' })
      } else {
        this.pendingResumeOnForeground = false
        this.vad.reset(false)
        this.silenceWatchdog.reset()
        this.host.patch({ state: 'listening', ...IDLE_SILENCE_METER_PATCH })
      }
      return
    }
    if (this.deferIfBackgrounded()) {
      return
    }
    const postPlayback = Boolean(options?.postPlayback)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (
        !this.isInactiveOrMuted() &&
        this.needsContinuousMonitoring() &&
        !this.deferIfBackgrounded()
      ) {
        void this.startMonitoringCycle(postPlayback)
      }
    }, delayMs)
  }

  private deferIfBackgrounded(): boolean {
    if (this.host.getAppState() !== 'background' || this.host.getSnapshot().backgroundCallActive) {
      return false
    }
    this.pendingResumeOnForeground = true
    this.host.patch({ state: 'listening', recorderPhase: 'idle', captureDurationMs: 0 })
    return true
  }

  private async startMonitoringCycle(
    postPlayback = false,
    immediateCapture = false
  ): Promise<void> {
    const driver = this.host.getDriver()
    if (!driver || this.isInactiveOrMuted() || this.host.isPlaybackBusy()) {
      return
    }
    const channel = this.host.getChannel()
    if (channel && !channel.supportsRawAudio) {
      this.host.failWith(RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE)
      return
    }
    const token = this.turnToken
    this.monitoringActive = false
    this.monitoringStarting = true
    this.clearRestartTimer()
    this.host.onClearPreviewAndReplyTimeout()
    this.finishingCapture = false
    this.pendingResumeOnForeground = false
    this.silenceWatchdog.reset()
    this.host.patch(buildMonitoringStartPatch(this.vad, postPlayback, immediateCapture))
    await invokeStartRecorderMonitoring({
      driver,
      postPlayback,
      immediateCapture,
      continuous: this.needsContinuousMonitoring(),
      inBackground: this.host.getAppState() === 'background',
      uiMetersVisible: this.uiMetersVisible,
      isStaleOrMuted: () => this.turnToken !== token || this.isInactiveOrMuted(),
      onStartFailed: () => {
        this.monitoringStarting = false
        this.monitoringActive = false
        this.pendingHoldCapture = false
        this.pendingHoldRelease = null
      },
      onStartSucceeded: (res) => {
        this.monitoringStarting = false
        this.monitoringActive = true
        this.recorderRetries = 0
        if (this.pendingHoldCapture || immediateCapture) {
          this.pendingHoldCapture = false
          const queuedRelease = this.pendingHoldRelease
          this.pendingHoldRelease = null
          finalizeQueuedHoldCaptureStart({
            res,
            queuedRelease,
            continuous: this.needsContinuousMonitoring(),
            driver,
            vad: this.vad,
            patch: (d) => this.host.patch(d),
            onStopMonitoring: () => {
              this.monitoringActive = false
            },
            onCommit: () => this.finishCurrentUtterance()
          })
          return
        }
        this.host.patch({ recorderPhase: 'armed' })
      },
      failWith: (message) => this.host.failWith(message)
    })
  }

  handleRecorderLevel(event: RecorderLevelEvent): void {
    const driver = this.host.getDriver()
    const s = this.host.getSnapshot()
    if (!driver || this.isInactiveOrMuted() || s.state !== 'listening' || this.finishingCapture) {
      return
    }
    const result = processRecorderLevelFrame({
      event,
      captureMode: this.host.getSettings().captureMode,
      recorderPhase: s.recorderPhase,
      captureDurationMs: s.captureDurationMs,
      driver,
      vad: this.vad,
      silenceWatchdog: this.silenceWatchdog
    })
    if (result.commit) {
      void this.commitAndSendCurrentCapture(result.trimTrailingSilenceMs, false)
      return
    }
    applyRecorderLevelPatch({
      current: s,
      patch: result.patch,
      uiMetersVisible: this.uiMetersVisible,
      emitPatch: (d) => this.host.patch(d),
      emitPatchSilent: this.host.patchSilent
    })
  }

  handleRecorderMaxDuration(): void {
    if (this.canOperateCapture('capturing')) {
      this.vad.reset(false)
      void this.commitAndSendCurrentCapture(0, this.host.getSettings().captureMode !== 'hands_free')
    }
  }

  handleRecorderError(event: RecorderErrorEvent): void {
    const snap = this.host.getSnapshot()
    if (!snap.enabled || this.host.isDisposed() || snap.muted) {
      return
    }
    this.monitoringActive = false
    this.monitoringStarting = false
    this.host.getDriver()?.stopRecorder()
    this.vad.reset(false)
    this.recorderRetries += 1
    applyRecorderErrorRecovery({
      event,
      retries: this.recorderRetries,
      patch: (d) => this.host.patch(d),
      scheduleListen: (ms) => this.scheduleListen(ms),
      failWith: (msg) => this.host.failWith(msg)
    })
  }

  forceStartCapture(): void {
    const driver = this.host.getDriver()
    const snap = this.host.getSnapshot()
    if (!driver || !snap.enabled || this.finishingCapture || this.host.isDisposed()) {
      return
    }
    if (this.canOperateCapture('armed')) {
      tryBeginArmedRecorderCapture({ driver, vad: this.vad, patch: (d) => this.host.patch(d) })
      return
    }
    if (this.canOperateCapture('capturing')) {
      return
    }
    if (this.monitoringStarting) {
      this.pendingHoldCapture = true
      this.pendingHoldRelease = null
      return
    }
    // Barge in cleanly if user taps Start during startup arming or while assistant is still speaking.
    this.beginHoldToTalk()
  }

  beginHoldToTalk(): boolean {
    const driver = this.host.getDriver()
    const snap = this.host.getSnapshot()
    if (!driver || !snap.enabled || this.finishingCapture || this.host.isDisposed()) {
      return false
    }
    if (this.canOperateCapture('armed')) {
      this.forceStartCapture()
      return this.host.getSnapshot().recorderPhase === 'capturing'
    }
    if (this.monitoringStarting) {
      this.pendingHoldCapture = true
      this.pendingHoldRelease = null
      return true
    }
    this.cancelActiveCapture()
    this.host.onCancelReplyForBargeIn()
    this.pendingHoldCapture = true
    this.pendingHoldRelease = null
    this.host.patch(HOLD_BARGE_IN_PATCH)
    void this.startMonitoringCycle(false, !this.needsContinuousMonitoring())
    return true
  }

  commitHoldToTalk(): void {
    if (this.pendingHoldCapture || this.monitoringStarting) {
      this.pendingHoldRelease = 'commit'
      return
    }
    this.finishCurrentUtterance()
  }

  cancelHoldToTalk(): void {
    if (this.pendingHoldCapture || this.monitoringStarting) {
      this.pendingHoldRelease = 'cancel'
      this.pendingHoldCapture = false
      return
    }
    if (this.canOperateCapture('capturing')) {
      this.cancelCurrentUtterance()
    }
  }

  finishCurrentUtterance(): void {
    if (this.canOperateCapture('capturing')) {
      this.vad.reset(false)
      void this.commitAndSendCurrentCapture(0, true)
    }
  }

  cancelCurrentUtterance(): void {
    if (!this.canOperateCapture('capturing')) {
      return
    }
    if (!this.needsContinuousMonitoring()) {
      this.releaseIdleMicHardware({ errorMessage: null })
      return
    }
    this.vad.reset(false)
    this.silenceWatchdog.reset()
    this.host.getDriver()?.discardRecorderCapture()
    this.host.patch({ recorderPhase: 'armed', captureDurationMs: 0, errorMessage: null })
  }

  private makeDeliveryHost(token: number) {
    return createRecorderDeliveryHost({
      getDriver: this.host.getDriver,
      getChannel: this.host.getChannel,
      isStale: () =>
        !this.host.getSnapshot().enabled || this.turnToken !== token || this.host.isDisposed(),
      onBeforeAudioSend: this.host.onBeforeAudioSend,
      onAudioSent: this.host.onAudioSent,
      patch: this.host.patch,
      failWith: this.host.failWith,
      scheduleListen: (ms) => this.scheduleListen(ms),
      setLastFailedAudio: (p) => {
        this.lastFailedAudio = p
      }
    })
  }

  retryLastFailedAudio(): void {
    const resolved = resolveRetryableAudioCache({
      cached: this.lastFailedAudio,
      channel: this.host.getChannel(),
      finishingCapture: this.finishingCapture,
      enabled: this.host.getSnapshot().enabled,
      clearCache: () => {
        this.lastFailedAudio = null
      },
      patch: (d) => this.host.patch(d)
    })
    if (!resolved) {
      return
    }
    const token = this.turnToken
    this.finishingCapture = true
    this.monitoringActive = false
    this.clearRestartTimer()
    void runRetryFailedAudioFlow({
      host: this.makeDeliveryHost(token),
      cached: resolved.cached,
      channel: resolved.channel
    }).finally(() => {
      if (this.turnToken === token) {
        this.finishingCapture = false
      }
    })
  }

  private async commitAndSendCurrentCapture(
    trimTrailingSilenceMs: number,
    skipSpeechValidation: boolean
  ): Promise<void> {
    const driver = this.host.getDriver()
    if (!driver || this.finishingCapture || !this.host.getSnapshot().enabled) {
      return
    }
    const token = this.turnToken
    this.finishingCapture = true
    this.monitoringActive = false
    this.clearRestartTimer()
    try {
      await runCommitCapturedAudioFlow({
        host: this.makeDeliveryHost(token),
        driver,
        trimTrailingSilenceMs,
        validation: this.vad.getBufferValidationConfig(skipSpeechValidation)
      })
    } finally {
      if (this.turnToken === token) {
        this.finishingCapture = false
      }
    }
  }

  handleBackgroundOrFocusLoss(shouldResume: boolean): void {
    this.cancelActiveCapture()
    this.pendingResumeOnForeground = shouldResume
  }

  private isInactiveOrMuted(): boolean {
    const s = this.host.getSnapshot()
    return !s.enabled || this.host.isDisposed() || s.muted || s.audioFocusPaused !== 'none'
  }

  handleForegroundActive(): void {
    this.syncNativeLevelProfile()
    const snap = this.host.getSnapshot()
    if (
      !this.isInactiveOrMuted() &&
      this.needsContinuousMonitoring() &&
      (this.pendingResumeOnForeground ||
        (snap.state === 'listening' && !this.host.isPlaybackBusy()))
    ) {
      this.pendingResumeOnForeground = false
      this.scheduleListen(400)
    }
  }
}
