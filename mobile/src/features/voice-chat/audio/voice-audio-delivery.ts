import type {
  BackgroundCallPermissionsStatus,
  BackgroundCallServiceOptions,
  BeginRecorderCaptureResult,
  FinishRecorderCaptureOptions,
  FinishRecorderCaptureResult,
  ReadAudioFileBase64Result,
  RecorderLevelEvent,
  StartBackgroundCallServiceResult,
  StartRecorderMonitoringOptions,
  StartRecorderMonitoringResult,
  VoiceAudioCacheWriteResult,
  VoiceChatPermissionResponse
} from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { VoiceChatSessionChannel } from '../session/voice-chat-session-bridge'
import type { RecorderPhase, VoiceCaptureMode } from '../types'
import {
  MIC_SILENT_WARNING_MS,
  MIC_SILENT_WARNING_TEXT,
  RECORDER_MONITOR_OPTIONS,
  type VoiceChatEngineSnapshot
} from '../voice-chat-engine-types'
import {
  hashVoiceAudioCacheKey,
  VOICE_AUDIO_CACHE_MAX_BYTES,
  VOICE_AUDIO_CACHE_MAX_ENTRIES
} from './voice-audio-cache'
import type { VadBufferValidationConfig, VoiceActivityDetector } from './voice-vad'

export type VoiceChatRecorderDriver = {
  requestMicrophonePermissionAsync(): Promise<VoiceChatPermissionResponse>
  startRecorderMonitoring(
    options: StartRecorderMonitoringOptions
  ): Promise<StartRecorderMonitoringResult>
  beginRecorderCapture(): BeginRecorderCaptureResult
  discardRecorderCapture(): boolean
  finishRecorderCapture(options: FinishRecorderCaptureOptions): Promise<FinishRecorderCaptureResult>
  stopRecorder(): void
  readAudioFileBase64(pathOrUri: string): Promise<ReadAudioFileBase64Result>
  deleteRecordedAudioFile(pathOrUri: string): boolean
  cleanupAudioCache(): void
  setRecorderLevelProfile?(intervalMs: number, enabled: boolean): void
  putVoiceAudioCacheBase64?(options: {
    key: string
    base64: string
    maxEntries?: number
    maxBytes?: number
  }): Promise<VoiceAudioCacheWriteResult>
  getBackgroundCallPermissionsAsync?(): Promise<BackgroundCallPermissionsStatus>
  startBackgroundCallService?(
    options: BackgroundCallServiceOptions
  ): Promise<StartBackgroundCallServiceResult>
  updateBackgroundCallService?(options: BackgroundCallServiceOptions): void
  setAppBackgrounded?(inBackground: boolean): void
  stopBackgroundCallService?(): void
  reacquireCallAudioFocus?(): boolean
  moveAppToBackground?(): boolean
}

function cacheUploadedVoiceOnDriver(
  driver: VoiceChatRecorderDriver | null | undefined,
  uploadedPath: string | undefined,
  base64: string
): void {
  if (!driver?.putVoiceAudioCacheBase64 || !uploadedPath?.trim() || !base64.trim()) {
    return
  }
  const key = hashVoiceAudioCacheKey(uploadedPath)
  void driver
    .putVoiceAudioCacheBase64({
      key,
      base64,
      maxEntries: VOICE_AUDIO_CACHE_MAX_ENTRIES,
      maxBytes: VOICE_AUDIO_CACHE_MAX_BYTES
    })
    .then((res) => {
      if (res.ok) {
        logVoiceDiag('bubble.cache.put', `key=${key} bytes=${res.bytes}`)
      }
    })
    .catch((err: unknown) => {
      logVoiceDiag('bubble.cache.err', err instanceof Error ? err.message : String(err))
    })
}

export type FailedAudioRetryPayload = {
  fileName: string
  base64: string
  durationMs: number
  summary: string
  targetChannel: VoiceChatSessionChannel
}

/** Briefly waits for React's session binding effect to attach a channel after cold orb quick-hold. */
export async function waitForAttachedSessionChannel(args: {
  getChannel: () => VoiceChatSessionChannel | null
  isCancelled: () => boolean
  maxAttempts?: number
  intervalMs?: number
}): Promise<VoiceChatSessionChannel | null> {
  const { getChannel, isCancelled, maxAttempts = 15, intervalMs = 60 } = args
  let channel = getChannel()
  for (let wait = 0; wait < maxAttempts && !channel; wait += 1) {
    await new Promise((r) => setTimeout(r, intervalMs))
    if (isCancelled()) {
      return null
    }
    channel = getChannel()
  }
  return channel
}

export type DeliverCapturedAudioResult =
  | { kind: 'sent'; summary: string }
  | { kind: 'too_short' }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string; retryDelayMs: number; retryPayload?: FailedAudioRetryPayload }

const MIN_FINALIZED_AUDIO_MS = 350

/**
 * Finalizes the native recording, reads its base64 bytes, uploads via Orca's existing attachment
 * RPC, sends the session message, and unconditionally deletes the local temp audio file.
 */
export async function deliverCapturedAudioTurn(args: {
  driver: VoiceChatRecorderDriver
  channel: VoiceChatSessionChannel
  trimTrailingSilenceMs: number
  validation?: VadBufferValidationConfig
  isCancelled: () => boolean
  onBeforeSend: (summary: string) => void
}): Promise<DeliverCapturedAudioResult> {
  const { driver, channel, trimTrailingSilenceMs, validation, isCancelled, onBeforeSend } = args
  let localFilePath: string | null = null

  try {
    logVoiceDiag(
      'rec.finish',
      `trimMs=${trimTrailingSilenceMs} val=${validation?.validateSpeech ? 'on' : 'off'}`
    )
    const captured = await driver.finishRecorderCapture({
      trimTrailingSilenceMs,
      ...validation
    })
    if (captured.ok) {
      localFilePath = captured.path
      const voicedTag =
        typeof captured.voicedMs === 'number' ? ` voiced=${captured.voicedMs}ms` : ''
      logVoiceDiag(
        'rec.encoded',
        `fmt=${captured.format} bytes=${captured.bytes} dur=${captured.durationMs}ms${voicedTag}`
      )
    }
    if (isCancelled()) {
      return { kind: 'cancelled' }
    }
    if (!captured.ok) {
      if (captured.error === 'empty_capture' || captured.error === 'no_speech_detected') {
        logVoiceDiag(
          'rec.discard',
          `${captured.error} voiced=${captured.voicedMs ?? 0}ms cluster=${captured.maxClusterMs ?? 0}ms`
        )
        return { kind: 'too_short' }
      }
      logVoiceDiag('rec.finish.err', captured.error)
      return {
        kind: 'error',
        message: `[录音封装] ${captured.error}`,
        retryDelayMs: 1500
      }
    }

    if (captured.durationMs < MIN_FINALIZED_AUDIO_MS) {
      logVoiceDiag('rec.short', `dur=${captured.durationMs}ms`)
      return { kind: 'too_short' }
    }

    const encoded = await driver.readAudioFileBase64(captured.path)
    if (isCancelled()) {
      return { kind: 'cancelled' }
    }
    if (!encoded.ok) {
      logVoiceDiag('rec.readBase64.err', encoded.error)
      return {
        kind: 'error',
        message: `[读取音频] ${encoded.error}`,
        retryDelayMs: 1500
      }
    }

    const summary = `${(captured.durationMs / 1000).toFixed(1)}s ${captured.format.toUpperCase()}`
    onBeforeSend(summary)
    channel.beginListeningForReply()

    const sendRes = await channel.sendAudioMessage({
      fileName: captured.fileName,
      base64: encoded.base64,
      durationMs: captured.durationMs,
      isCancelled
    })

    if (isCancelled() || sendRes.cancelled) {
      channel.stopListeningForReply()
      return { kind: 'cancelled' }
    }

    if (!sendRes.ok) {
      channel.stopListeningForReply()
      return {
        kind: 'error',
        message: sendRes.error ?? '原声发送失败',
        retryDelayMs: 2400,
        retryPayload: {
          fileName: captured.fileName,
          base64: encoded.base64,
          durationMs: captured.durationMs,
          summary,
          targetChannel: channel
        }
      }
    }

    cacheUploadedVoiceOnDriver(driver, sendRes.uploadedPath, encoded.base64)

    return { kind: 'sent', summary }
  } finally {
    if (localFilePath) {
      driver.deleteRecordedAudioFile(localFilePath)
    }
  }
}

export async function retryFailedAudioDelivery(args: {
  cached: FailedAudioRetryPayload
  channel: VoiceChatSessionChannel
  driver?: VoiceChatRecorderDriver | null
  isCancelled: () => boolean
}): Promise<{ ok: true } | { ok: false; cancelled?: boolean; error: string }> {
  const { cached, channel, driver, isCancelled } = args
  channel.beginListeningForReply()
  const res = await channel.sendAudioMessage({
    fileName: cached.fileName,
    base64: cached.base64,
    durationMs: cached.durationMs,
    isCancelled
  })
  if (isCancelled() || res.cancelled) {
    channel.stopListeningForReply()
    return { ok: false, cancelled: true, error: 'cancelled' }
  }
  if (!res.ok) {
    channel.stopListeningForReply()
    return { ok: false, error: res.error ?? '原声重试发送失败' }
  }
  cacheUploadedVoiceOnDriver(driver, res.uploadedPath, cached.base64)
  return { ok: true }
}

export function previewSampleText(edgeVoice: string): string {
  return edgeVoice.startsWith('en-')
    ? 'Hello! Orca voice playback is ready.'
    : '你好，我是 Orca 语音助手，现在的音色和语速听起来自然吗？'
}

export function formatRecorderStartError(error: string | null | undefined): string {
  return error === 'recorder_busy'
    ? '麦克风正被其他应用占用，请关闭后重试'
    : `原声录音启动失败：${error ?? 'unknown'}`
}

/** Detects prolonged all-zero or completely flat-line PCM (e.g. screen-recorder mic preemption). */
export class MicSilenceWatchdog {
  private silentDurationMs = 0
  private lastRmsDb: number | null = null
  private warned = false

  reset(): void {
    this.silentDurationMs = 0
    this.lastRmsDb = null
    this.warned = false
  }

  feed(input: { rmsDb: number; peakNorm: number; allZero?: boolean; frameMs: number }): {
    warning: string | null
    newlyTriggered: boolean
  } {
    const isAllZero = input.allZero === true || (input.rmsDb <= -59.5 && input.peakNorm <= 0.0002)
    const isFlatLow =
      this.lastRmsDb !== null && Math.abs(input.rmsDb - this.lastRmsDb) < 0.05 && input.rmsDb <= -52
    this.lastRmsDb = input.rmsDb

    if (isAllZero || isFlatLow) {
      this.silentDurationMs += Math.max(1, input.frameMs)
      if (this.silentDurationMs >= MIC_SILENT_WARNING_MS) {
        const newlyTriggered = !this.warned
        this.warned = true
        return { warning: MIC_SILENT_WARNING_TEXT, newlyTriggered }
      }
      return { warning: this.warned ? MIC_SILENT_WARNING_TEXT : null, newlyTriggered: false }
    }

    this.silentDurationMs = 0
    this.warned = false
    return { warning: null, newlyTriggered: false }
  }
}

export function applyVadDecisionToRecorder(args: {
  driver: VoiceChatRecorderDriver
  vad: { reset(resetNoiseFloor?: boolean): void }
  rmsDb: number
  decision:
    | { action: 'none'; phase: 'armed' | 'speaking'; captureDurationMs: number }
    | { action: 'begin_capture'; speechDurationMs: number }
    | { action: 'discard' }
    | { action: 'commit'; trimTrailingSilenceMs: number }
}):
  | { commit: true; trimTrailingSilenceMs: number }
  | {
      commit: false
      rmsDb: number
      recorderPhase: 'armed' | 'capturing'
      captureDurationMs: number
    } {
  const { driver, vad, rmsDb, decision } = args
  if (decision.action === 'begin_capture') {
    const started = driver.beginRecorderCapture()
    if (!started.capturing) {
      vad.reset(false)
      return { commit: false, rmsDb, recorderPhase: 'armed', captureDurationMs: 0 }
    }
    return {
      commit: false,
      rmsDb,
      recorderPhase: 'capturing',
      captureDurationMs: decision.speechDurationMs
    }
  }
  if (decision.action === 'discard') {
    driver.discardRecorderCapture()
    return { commit: false, rmsDb, recorderPhase: 'armed', captureDurationMs: 0 }
  }
  if (decision.action === 'commit') {
    return { commit: true, trimTrailingSilenceMs: decision.trimTrailingSilenceMs }
  }
  return {
    commit: false,
    rmsDb,
    recorderPhase: decision.phase === 'speaking' ? 'capturing' : 'armed',
    captureDurationMs: decision.phase === 'speaking' ? decision.captureDurationMs : 0
  }
}

export function processRecorderLevelFrame(args: {
  event: RecorderLevelEvent
  captureMode: VoiceCaptureMode
  recorderPhase: RecorderPhase
  captureDurationMs: number
  driver: VoiceChatRecorderDriver
  vad: VoiceActivityDetector
  silenceWatchdog: MicSilenceWatchdog
}):
  | { commit: true; trimTrailingSilenceMs: number }
  | { commit: false; patch: Partial<VoiceChatEngineSnapshot> } {
  const { event, captureMode, recorderPhase, captureDurationMs, driver, vad, silenceWatchdog } =
    args
  const frameMs = event.frameMs || RECORDER_MONITOR_OPTIONS.levelIntervalMs
  const voiceBandDb =
    typeof event.voiceBandDb === 'number' && Number.isFinite(event.voiceBandDb)
      ? event.voiceBandDb
      : event.rmsDb
  const silenceCheck = silenceWatchdog.feed({
    rmsDb: event.rmsDb,
    peakNorm: event.peakNorm,
    allZero: event.allZero,
    frameMs
  })
  if (silenceCheck.newlyTriggered) {
    logVoiceDiag(
      'mic.silent',
      `rms=${event.rmsDb.toFixed(1)} peak=${event.peakNorm.toFixed(4)} allZero=${String(event.allZero ?? false)}`
    )
  }

  if (captureMode === 'manual' || captureMode === 'ptt') {
    const nextDuration =
      recorderPhase === 'capturing'
        ? Math.max(captureDurationMs + frameMs, event.captureDurationMs || 0)
        : 0
    return {
      commit: false,
      patch: {
        rmsDb: event.rmsDb,
        voiceBandDb,
        micSilentWarning: silenceCheck.warning,
        captureDurationMs: nextDuration
      }
    }
  }

  const decision = vad.feed({
    rmsDb: event.rmsDb,
    voiceBandDb,
    voiceBandRatio: event.voiceBandRatio,
    zcr: event.zcr,
    crestFactor: event.crestFactor,
    frameMs,
    captureDurationMs: event.captureDurationMs
  })
  if (decision.action === 'discard') {
    logVoiceDiag('vad.discard', `${decision.reason} voiced=${decision.speechDurationMs}ms`)
  }
  const applied = applyVadDecisionToRecorder({ driver, vad, rmsDb: event.rmsDb, decision })
  if (applied.commit) {
    return { commit: true, trimTrailingSilenceMs: applied.trimTrailingSilenceMs }
  }
  const thresholds = vad.getThresholds()
  return {
    commit: false,
    patch: {
      rmsDb: applied.rmsDb,
      voiceBandDb,
      thresholdDb: applied.recorderPhase === 'capturing' ? thresholds.holdDb : thresholds.startDb,
      noiseFloorDb: thresholds.noiseFloorDb,
      micSilentWarning: silenceCheck.warning,
      recorderPhase: applied.recorderPhase,
      captureDurationMs: applied.captureDurationMs
    }
  }
}
