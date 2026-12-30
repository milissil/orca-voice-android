import type {
  AudioFocusChangedEvent,
  BackgroundServiceStateEvent,
  FloatingBubbleAction,
  FloatingBubbleMode
} from '../../../modules/orca-voice-chat/src/index'
import type { VoiceChatRecorderDriver } from './audio/voice-audio-delivery'
import { deriveFloatingBubblePhase } from './components/floating-dock-geometry'
import { logVoiceDiag } from './diagnostics/voice-chat-diagnostics'
import {
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE,
  type VoiceChatSessionChannel
} from './session/voice-chat-session-bridge'
import type { VoiceCaptureMode, VoiceChatSettings } from './types'
import type { VoiceChatEngineSnapshot } from './voice-chat-engine-types'

export type SyncBgServiceResult =
  | { kind: 'noop' }
  | { kind: 'started'; overlayGranted: boolean }
  | { kind: 'error'; message: string }

export function floatingBubbleModeForCaptureMode(
  captureMode: VoiceCaptureMode
): FloatingBubbleMode {
  return captureMode === 'hands_free' ? 'call' : 'standby'
}

/**
 * Starts the Android 14+ foreground bubble service for ALL capture modes (`hands_free`, `manual`, `ptt`)
 * whenever `backgroundFloatingCallEnabled` is enabled.
 * Starting from foreground with `microphone|mediaPlayback` avoids Android 14+ background `SecurityException`
 * when long-pressing the desktop bubble while `manual`/`ptt` standby keeps `AudioRecord` & WakeLock OFF.
 */
export async function startNativeBackgroundCallServiceIfReady(args: {
  driver: VoiceChatRecorderDriver
  snapshot: VoiceChatEngineSnapshot
  captureMode: VoiceCaptureMode
  botDisplayName: string
  getAppState: () => string
  isStale: () => boolean
}): Promise<SyncBgServiceResult> {
  const { driver, snapshot, captureMode, botDisplayName, getAppState, isStale } = args
  if (
    snapshot.backgroundCallActive ||
    !driver.getBackgroundCallPermissionsAsync ||
    !driver.startBackgroundCallService
  ) {
    return { kind: 'noop' }
  }
  const perms = await driver.getBackgroundCallPermissionsAsync().catch((err: unknown) => {
    logVoiceDiag('bg.perm.err', err instanceof Error ? err.message : String(err))
    return null
  })
  if (isStale() || !perms || !perms.recordAudioGranted) {
    return { kind: 'noop' }
  }

  const mode = floatingBubbleModeForCaptureMode(captureMode)
  const phase = deriveFloatingBubblePhase({
    state: snapshot.state,
    recorderPhase: snapshot.recorderPhase,
    muted: snapshot.muted,
    audioFocusPaused: snapshot.audioFocusPaused,
    connected: true,
    captureMode
  })
  const statusHint = mode === 'standby' ? '桌面悬浮球待命中 · 长按浮球说话' : '后台持续聆听中'

  const started = await driver
    .startBackgroundCallService({
      mode,
      phase,
      muted: snapshot.muted,
      focusPaused: snapshot.audioFocusPaused !== 'none',
      callStartedAtMs: snapshot.callStartedAtMs ?? Date.now(),
      botName: botDisplayName,
      statusHint,
      hasLastReply: snapshot.lastReplyText.trim().length > 0,
      showOverlay: perms.overlayGranted && getAppState() === 'background'
    })
    .catch((err: unknown) => ({
      started: false,
      overlayGranted: perms.overlayGranted,
      error: err instanceof Error ? err.message : 'start_service_failed'
    }))

  if (isStale()) {
    if (started.started) {
      driver.stopBackgroundCallService?.()
    }
    return { kind: 'noop' }
  }
  if (started.started) {
    logVoiceDiag('bg.service.on', `mode=${mode} overlay=${String(started.overlayGranted)}`)
    return { kind: 'started', overlayGranted: started.overlayGranted }
  }
  const errMsg = started.error ?? 'start_service_failed'
  logVoiceDiag('bg.service.err', errMsg)
  return { kind: 'error', message: errMsg }
}

/** Coordinates in-place quick hold-to-talk triggered by long-pressing the collapsed floating orb. */
export class QuickOrbHoldCoordinator {
  private pendingRelease: 'commit' | 'cancel' | null = null
  private activating = false

  async begin(args: {
    isDisposed: () => boolean
    isEnabled: () => boolean
    hasSpeakingMessageOrPreview: () => boolean
    isSpeakingOrBusy: () => boolean
    stopSpecificMessage: () => void
    bargeInReply: () => void
    enableForImmediateCapture: () => Promise<boolean>
    beginHoldToTalk: () => boolean
    commitHoldToTalk: () => void
    cancelHoldToTalk: () => void
  }): Promise<boolean> {
    if (args.isDisposed()) {
      return false
    }
    this.pendingRelease = null
    if (args.hasSpeakingMessageOrPreview()) {
      args.stopSpecificMessage()
    }
    if (args.isEnabled()) {
      if (args.isSpeakingOrBusy()) {
        args.bargeInReply()
      }
      return args.beginHoldToTalk()
    }
    this.activating = true
    const ok = await args.enableForImmediateCapture()
    this.activating = false
    if (!ok || args.isDisposed()) {
      this.pendingRelease = null
      return false
    }
    const queued = this.pendingRelease
    this.pendingRelease = null
    if (queued === 'cancel') {
      args.cancelHoldToTalk()
      return false
    }
    if (queued === 'commit') {
      args.commitHoldToTalk()
    }
    return true
  }

  commit(commitHoldToTalk: () => void): void {
    if (this.activating) {
      this.pendingRelease = 'commit'
      return
    }
    commitHoldToTalk()
  }

  cancel(cancelHoldToTalk: () => void): void {
    if (this.activating) {
      this.pendingRelease = 'cancel'
      return
    }
    cancelHoldToTalk()
  }
}

export function dispatchFloatingBubbleAction(
  action: FloatingBubbleAction,
  handlers: {
    isFocusPaused: () => boolean
    stopVoiceChat: () => void
    resumeFromAudioFocusPause: () => void
    toggleMute: () => void
    replayLastReply: () => void
    beginQuickOrbHold: () => void
    commitQuickOrbHold: () => void
    cancelQuickOrbHold: () => void
  }
): void {
  logVoiceDiag('bubble.action', action)
  if (action === 'hangup') {
    handlers.stopVoiceChat()
  } else if (action === 'resume_focus') {
    handlers.resumeFromAudioFocusPause()
  } else if (action === 'toggle_mute') {
    if (handlers.isFocusPaused()) {
      handlers.resumeFromAudioFocusPause()
    } else {
      handlers.toggleMute()
    }
  } else if (action === 'replay') {
    handlers.replayLastReply()
  } else if (action === 'quick_hold_start') {
    handlers.beginQuickOrbHold()
  } else if (action === 'quick_hold_commit') {
    handlers.commitQuickOrbHold()
  } else if (action === 'quick_hold_cancel') {
    handlers.cancelQuickOrbHold()
  }
}

const FOREGROUND_WAITING_RECOVERY_MS = 15_000

export function applyAudioFocusTransition(args: {
  event: AudioFocusChangedEvent
  snapshot: VoiceChatEngineSnapshot
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  scheduleListen: (delayMs: number) => void
  handleBackgroundOrFocusLoss: (shouldResume: boolean) => void
  clearReplyTimeout: () => void
  stopPlayback: () => void
}): void {
  const { event, snapshot } = args
  logVoiceDiag('audio.focus', `${event.state}:${event.reason}`)
  if (event.state === 'gain') {
    if (snapshot.audioFocusPaused === 'transient') {
      args.patch({ audioFocusPaused: 'none', errorMessage: null })
      if (!snapshot.muted) {
        args.scheduleListen(350)
      }
    }
    return
  }
  const pauseKind = event.state === 'loss_transient' ? 'transient' : 'permanent'
  args.handleBackgroundOrFocusLoss(false)
  args.clearReplyTimeout()
  args.stopPlayback()
  args.patch({
    state: 'listening',
    audioFocusPaused: pauseKind,
    recorderPhase: 'idle',
    captureDurationMs: 0,
    speakingText: '',
    isPreviewing: false
  })
}

export function applyAppLifecycleTransition(args: {
  nextAppState: string
  snapshot: VoiceChatEngineSnapshot
  driver: VoiceChatRecorderDriver | null
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  handleBackgroundOrFocusLoss: (shouldResume: boolean) => void
  clearReplyTimeout: () => void
  armReplyTimeout: (timeoutMs: number) => void
  handleForegroundActive: () => void
  syncBackgroundCallService: () => void
  syncLevelProfile: () => void
}): void {
  const { nextAppState, snapshot, driver } = args
  if (nextAppState === 'background') {
    driver?.setAppBackgrounded?.(true)
    args.syncLevelProfile()
    if (snapshot.backgroundCallActive) {
      logVoiceDiag('app.bg.keepalive', `state=${snapshot.state}`)
      return
    }
    const shouldResume =
      !snapshot.muted &&
      snapshot.audioFocusPaused === 'none' &&
      (snapshot.state === 'listening' || snapshot.state === 'sending')
    args.handleBackgroundOrFocusLoss(shouldResume)
    args.clearReplyTimeout()
    args.patch({
      recorderPhase: 'idle',
      captureDurationMs: 0,
      ...(snapshot.state === 'sending' ? { state: 'listening' } : {})
    })
    return
  }
  if (nextAppState === 'active') {
    driver?.setAppBackgrounded?.(false)
    args.syncLevelProfile()
    if (!snapshot.backgroundCallActive) {
      if (snapshot.audioFocusPaused === 'transient') {
        args.patch({ audioFocusPaused: 'none' })
      }
      if (snapshot.state === 'waiting_reply') {
        args.armReplyTimeout(FOREGROUND_WAITING_RECOVERY_MS)
      }
      args.handleForegroundActive()
      args.syncBackgroundCallService()
    }
  }
}

export function updateRunningBackgroundServiceMode(args: {
  driver: VoiceChatRecorderDriver | null
  snapshot: VoiceChatEngineSnapshot
  prevMode: VoiceCaptureMode
  next: VoiceChatSettings
}): void {
  const { driver, snapshot, prevMode, next } = args
  if (
    !snapshot.backgroundCallActive ||
    !next.backgroundFloatingCallEnabled ||
    prevMode === next.captureMode
  ) {
    return
  }
  driver?.updateBackgroundCallService?.({
    mode: floatingBubbleModeForCaptureMode(next.captureMode),
    statusHint:
      next.captureMode === 'hands_free' ? '后台持续聆听中' : '桌面悬浮球待命中 · 长按浮球说话'
  })
}

export function applyBackgroundServiceStateEvent(args: {
  event: BackgroundServiceStateEvent
  snapshot: VoiceChatEngineSnapshot
  onStartupFailed: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  onBackgroundCallActiveChange?: (active: boolean) => void
}): void {
  const { event, snapshot, onStartupFailed, patch, onBackgroundCallActiveChange } = args
  if (!event.running) {
    if (event.error) {
      // Prevent an in-flight startBackgroundCallService promise from overriding a native startup error.
      onStartupFailed()
      logVoiceDiag('bg.service.stopped', event.error)
      const wasActive = snapshot.backgroundCallActive
      patch({ backgroundCallActive: false, errorMessage: `[后台悬浮服务] ${event.error}` })
      if (wasActive) {
        onBackgroundCallActiveChange?.(false)
      }
    } else if (snapshot.backgroundCallActive) {
      logVoiceDiag('bg.service.stopped', 'service_ended')
      patch({ backgroundCallActive: false })
      onBackgroundCallActiveChange?.(false)
    }
  } else if (event.error) {
    logVoiceDiag('bg.service.warn', event.error)
    patch({ errorMessage: `[系统悬浮窗] ${event.error}` })
  }
}

export function applyChannelSwitchTransition(args: {
  prev: VoiceChatSessionChannel | null
  next: VoiceChatSessionChannel | null
  switchedBetweenSessions: boolean
  snapshot: VoiceChatEngineSnapshot
  clearFailedAudio: () => void
  cancelActiveCapture: () => void
  resetReplyAll: () => void
  clearReplyTimeout: () => void
  stopPlayback: () => void
  clearPendingSwitchSpeech: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  failWith: (message: string) => void
  scheduleListen: (delayMs: number) => void
}): void {
  const { prev, next, switchedBetweenSessions, snapshot } = args
  const switchedChannelInstance = prev !== null && prev !== next

  // Switching between two live chat sessions clears cached retry audio, active capture, and last reply (BUG-07).
  if (switchedChannelInstance || switchedBetweenSessions) {
    prev?.stopListeningForReply()
    args.clearFailedAudio()
    if (snapshot.enabled) {
      args.cancelActiveCapture()
      args.resetReplyAll()
      args.stopPlayback()
    }
    args.patch({
      canRetryLastAudio: false,
      lastReplyText: '',
      speakingText: '',
      ...(snapshot.enabled
        ? { state: 'listening', recorderPhase: 'idle', captureDurationMs: 0, errorMessage: null }
        : {})
    })
  }
  if (!snapshot.enabled) {
    return
  }
  if (next && !next.supportsRawAudio) {
    args.clearPendingSwitchSpeech()
    args.cancelActiveCapture()
    args.clearReplyTimeout()
    args.failWith(RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE)
    return
  }
  if (
    next?.supportsRawAudio &&
    (switchedChannelInstance ||
      switchedBetweenSessions ||
      (snapshot.state === 'error' &&
        snapshot.errorMessage === RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE))
  ) {
    args.patch({ errorMessage: null })
    args.scheduleListen(120)
  }
}

export async function verifyMicrophonePermissionForEnable(args: {
  isPlatformSupported: () => boolean
  driver: VoiceChatRecorderDriver | null
  isDisposed: () => boolean
  failWith: (message: string, extra?: Partial<VoiceChatEngineSnapshot>) => void
}): Promise<boolean> {
  if (!args.isPlatformSupported() || !args.driver) {
    args.failWith('当前平台暂不支持安卓语音对讲')
    return false
  }
  const perm = await args.driver.requestMicrophonePermissionAsync()
  logVoiceDiag(
    'mic.perm',
    `granted=${perm.granted} ask=${String(perm.canAskAgain ?? true)} status=${perm.status ?? 'unknown'}`
  )
  if (!perm.granted || args.isDisposed()) {
    if (!args.isDisposed()) {
      args.failWith(
        perm.canAskAgain === false
          ? '[权限] 麦克风权限已被拒绝，请点击「去系统设置」开启后重试'
          : '[权限] 需要麦克风权限才能开启原声对讲',
        { micPermissionDeniedPermanently: perm.canAskAgain === false }
      )
    }
    return false
  }
  return true
}
