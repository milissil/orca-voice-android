import type {
  RecorderErrorEvent,
  StartRecorderMonitoringResult
} from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { VoiceChatSessionChannel } from '../session/voice-chat-session-bridge'
import type { VoiceChatSettings } from '../types'
import {
  MAX_RECORDER_RETRIES,
  RECORDER_MONITOR_OPTIONS,
  VOICE_POST_PLAYBACK_CALIBRATION_MS,
  VOICE_START_CALIBRATION_MS,
  type VoiceChatEngineSnapshot
} from '../voice-chat-engine-types'
import {
  formatRecorderStartError,
  type FailedAudioRetryPayload,
  type VoiceChatRecorderDriver
} from './voice-audio-delivery'
import { DEFAULT_VAD_MAX_UTTERANCE_MS, VoiceActivityDetector } from './voice-vad'

export type RecorderCoordinatorHost = {
  getSnapshot: () => VoiceChatEngineSnapshot
  getSettings: () => VoiceChatSettings
  getDriver: () => VoiceChatRecorderDriver | null
  getChannel: () => VoiceChatSessionChannel | null
  getAppState: () => string
  isDisposed: () => boolean
  isPlaybackBusy: () => boolean
  stopPlayback: () => void
  onBeforeAudioSend: (summary: string) => void
  onAudioSent: () => void
  onClearPreviewAndReplyTimeout: () => void
  onCancelReplyForBargeIn: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  patchSilent?: (delta: Partial<VoiceChatEngineSnapshot>) => void
  failWith: (message: string) => void
}

export function createInitialVoiceActivityDetector(
  settings: VoiceChatSettings
): VoiceActivityDetector {
  return new VoiceActivityDetector({
    sensitivity: settings.vadSensitivity,
    silenceTimeoutMs: settings.silenceTimeoutMs,
    thresholdOffsetDb: settings.vadThresholdOffsetDb,
    maxUtteranceMs: DEFAULT_VAD_MAX_UTTERANCE_MS
  })
}

export const IDLE_SILENCE_METER_PATCH: Partial<VoiceChatEngineSnapshot> = {
  recorderPhase: 'idle',
  captureDurationMs: 0,
  micSilentWarning: null,
  rmsDb: -60,
  voiceBandDb: -60
}

export const HOLD_BARGE_IN_PATCH: Partial<VoiceChatEngineSnapshot> = {
  muted: false,
  isPreviewing: false,
  speakingText: '',
  speakingMessageId: null,
  errorMessage: null,
  state: 'listening',
  recorderPhase: 'idle',
  captureDurationMs: 0
}

export function buildMonitoringStartPatch(
  vad: VoiceActivityDetector,
  postPlayback: boolean,
  immediateCapture: boolean
): Partial<VoiceChatEngineSnapshot> {
  vad.beginFastNoiseCalibration(
    postPlayback ? VOICE_POST_PLAYBACK_CALIBRATION_MS : VOICE_START_CALIBRATION_MS
  )
  const { startDb, noiseFloorDb } = vad.getThresholds()
  return {
    state: 'listening',
    recorderPhase: immediateCapture ? 'capturing' : 'idle',
    captureDurationMs: 0,
    errorMessage: null,
    micSilentWarning: null,
    rmsDb: -60,
    voiceBandDb: -60,
    thresholdDb: startDb,
    noiseFloorDb
  }
}

export function applyRecorderErrorRecovery(args: {
  event: RecorderErrorEvent
  retries: number
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  scheduleListen: (delayMs: number) => void
  failWith: (message: string) => void
}): void {
  if (args.retries <= MAX_RECORDER_RETRIES) {
    args.patch({
      recorderPhase: 'idle',
      captureDurationMs: 0,
      errorMessage: `录音流波动（${args.event.reason}），正在自动恢复…`
    })
    args.scheduleListen(600)
    return
  }
  args.failWith(`录音异常：${args.event.reason}`)
}

export function resolveRetryableAudioCache(args: {
  cached: FailedAudioRetryPayload | null
  channel: VoiceChatSessionChannel | null
  finishingCapture: boolean
  enabled: boolean
  clearCache: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
}): { cached: FailedAudioRetryPayload; channel: VoiceChatSessionChannel } | null {
  const { cached, channel, finishingCapture, enabled } = args
  if (
    !cached ||
    !channel?.supportsRawAudio ||
    cached.targetChannel !== channel ||
    finishingCapture ||
    !enabled
  ) {
    if (cached && channel && cached.targetChannel !== channel) {
      args.clearCache()
      args.patch({ canRetryLastAudio: false })
    }
    return null
  }
  return { cached, channel }
}

export function tryBeginArmedRecorderCapture(args: {
  driver: VoiceChatRecorderDriver
  vad: VoiceActivityDetector
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
}): boolean {
  const started = args.driver.beginRecorderCapture()
  if (!started.capturing) {
    args.patch({ errorMessage: `开始录音失败：${started.error ?? 'unknown'}` })
    return false
  }
  args.vad.forceBeginSpeaking()
  args.patch({ recorderPhase: 'capturing', captureDurationMs: 0, errorMessage: null })
  return true
}

export function applyRecorderLevelPatch(args: {
  current: VoiceChatEngineSnapshot
  patch: Partial<VoiceChatEngineSnapshot>
  uiMetersVisible: boolean
  emitPatch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  emitPatchSilent?: (delta: Partial<VoiceChatEngineSnapshot>) => void
}): void {
  if (
    !args.uiMetersVisible &&
    !hasStructuralRecorderPatchChange(args.current, args.patch) &&
    args.emitPatchSilent
  ) {
    args.emitPatchSilent(args.patch)
  } else {
    args.emitPatch(args.patch)
  }
}

export function createRecorderDeliveryHost(args: {
  getDriver: () => VoiceChatRecorderDriver | null
  getChannel: () => VoiceChatSessionChannel | null
  isStale: () => boolean
  onBeforeAudioSend: (summary: string) => void
  onAudioSent: () => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  failWith: (message: string) => void
  scheduleListen: (delayMs: number) => void
  setLastFailedAudio: (payload: FailedAudioRetryPayload | null) => void
}) {
  return args
}

export function computeRecorderLevelIntervalMs(args: {
  isHandsFree: boolean
  inBackground: boolean
  uiMetersVisible: boolean
}): number {
  if (args.isHandsFree) {
    return args.inBackground || !args.uiMetersVisible
      ? 140
      : RECORDER_MONITOR_OPTIONS.levelIntervalMs
  }
  return args.inBackground || !args.uiMetersVisible ? 300 : 80
}

export function hasStructuralRecorderPatchChange(
  current: VoiceChatEngineSnapshot,
  patch: Partial<VoiceChatEngineSnapshot>
): boolean {
  return (
    (patch.recorderPhase !== undefined && patch.recorderPhase !== current.recorderPhase) ||
    (patch.micSilentWarning !== undefined && patch.micSilentWarning !== current.micSilentWarning)
  )
}

export function applyCaptureModeTransition(args: {
  prevMode: VoiceChatSettings['captureMode']
  nextMode: VoiceChatSettings['captureMode']
  snap: VoiceChatEngineSnapshot
  vad: VoiceActivityDetector
  releaseIdleMicHardware: () => void
  scheduleListen: (delayMs: number) => void
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  syncNativeLevelProfile: () => void
}): void {
  const { prevMode, nextMode, snap, vad } = args
  logVoiceDiag('mode.change', `${prevMode}->${nextMode}`)
  if (snap.state === 'listening') {
    if (nextMode !== 'hands_free') {
      if (snap.recorderPhase === 'capturing') {
        vad.setManualForced(true)
      } else {
        // Leaving hands-free into idle manual/ptt: immediately release hardware AudioRecord!
        args.releaseIdleMicHardware()
      }
    } else if (snap.recorderPhase === 'capturing') {
      vad.setManualForced(false)
    } else if (snap.recorderPhase === 'armed') {
      vad.beginFastNoiseCalibration(VOICE_START_CALIBRATION_MS)
    } else if (!snap.muted && snap.audioFocusPaused === 'none') {
      args.scheduleListen(120)
    }
  }
  if (nextMode !== 'hands_free' && snap.muted) {
    args.patch({ muted: false })
  }
  args.syncNativeLevelProfile()
}

export function finalizeQueuedHoldCaptureStart(args: {
  res: StartRecorderMonitoringResult
  queuedRelease: 'commit' | 'cancel' | null
  continuous: boolean
  driver: VoiceChatRecorderDriver
  vad: VoiceActivityDetector
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  onStopMonitoring: () => void
  onCommit: () => void
}): void {
  const { res, queuedRelease, continuous, driver, vad, patch, onStopMonitoring, onCommit } = args
  if (queuedRelease === 'cancel') {
    if (!continuous) {
      onStopMonitoring()
      driver.stopRecorder()
      patch({ recorderPhase: 'idle', captureDurationMs: 0 })
    } else {
      if (res.capturing) {
        driver.discardRecorderCapture()
      }
      patch({ recorderPhase: 'armed', captureDurationMs: 0 })
    }
    return
  }
  if (!res.capturing) {
    const started = driver.beginRecorderCapture()
    if (!started.capturing) {
      if (!continuous) {
        onStopMonitoring()
        driver.stopRecorder()
      }
      patch({
        recorderPhase: continuous ? 'armed' : 'idle',
        captureDurationMs: 0,
        errorMessage: `开始录音失败：${started.error ?? 'unknown'}`
      })
      return
    }
  }
  vad.forceBeginSpeaking()
  patch({ recorderPhase: 'capturing', captureDurationMs: 0, errorMessage: null })
  if (queuedRelease === 'commit') {
    onCommit()
  }
}

export async function invokeStartRecorderMonitoring(args: {
  driver: VoiceChatRecorderDriver
  postPlayback: boolean
  immediateCapture: boolean
  continuous: boolean
  inBackground: boolean
  uiMetersVisible: boolean
  isStaleOrMuted: () => boolean
  onStartFailed: () => void
  onStartSucceeded: (res: StartRecorderMonitoringResult) => void
  failWith: (message: string) => void
}): Promise<void> {
  const levelIntervalMs = computeRecorderLevelIntervalMs({
    isHandsFree: !args.immediateCapture && args.continuous,
    inBackground: args.inBackground,
    uiMetersVisible: args.uiMetersVisible
  })
  const res = await args.driver.startRecorderMonitoring({
    ...RECORDER_MONITOR_OPTIONS,
    preRollMs: args.immediateCapture ? 0 : RECORDER_MONITOR_OPTIONS.preRollMs,
    levelIntervalMs,
    ...(args.immediateCapture ? { startImmediatelyCapturing: true } : {})
  })
  if (args.isStaleOrMuted()) {
    args.onStartFailed()
    args.driver.stopRecorder()
    return
  }
  if (!res.started) {
    args.onStartFailed()
    logVoiceDiag('rec.start.err', res.error ?? 'unknown')
    args.failWith(formatRecorderStartError(res.error))
    return
  }
  logVoiceDiag(
    'rec.start.ok',
    `src=${res.audioSource ?? 'mic'} rate=${res.sampleRate ?? RECORDER_MONITOR_OPTIONS.sampleRate} ns=${String(res.nsEnabled ?? false)} agcOff=${String(res.agcDisabled ?? true)} postPlay=${String(args.postPlayback)} imm=${String(args.immediateCapture)}`
  )
  args.onStartSucceeded(res)
}
