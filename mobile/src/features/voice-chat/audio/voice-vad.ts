import type { VadSensitivity } from '../types'
import {
  DEFAULT_VAD_MAX_UTTERANCE_MS,
  DEFAULT_VAD_MIN_SPEECH_MS,
  DEFAULT_VAD_ONSET_FRAMES,
  DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS,
  DEFAULT_VAD_TAIL_PADDING_MS,
  VAD_SENSITIVITY_PRESETS,
  type VadBufferValidationConfig,
  type VadConfig,
  type VadDecision,
  type VadFrameInput,
  type VadPhase,
  type VadSensitivityPreset
} from './voice-vad-presets'

export {
  DEFAULT_VAD_MAX_UTTERANCE_MS,
  DEFAULT_VAD_MIN_SPEECH_MS,
  DEFAULT_VAD_ONSET_FRAMES,
  DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS,
  DEFAULT_VAD_TAIL_PADDING_MS,
  VAD_SENSITIVITY_PRESETS,
  type VadBufferValidationConfig,
  type VadConfig,
  type VadDecision,
  type VadFrameInput,
  type VadPhase,
  type VadSensitivityPreset
}

const INITIAL_NOISE_FLOOR_DB = -52
const MIN_NOISE_FLOOR_DB = -58
const MAX_NOISE_FLOOR_DB = -20
const MAX_START_THRESHOLD_DB = -10
const MIN_START_THRESHOLD_DB = -50
const MIN_SPEECH_ZCR = 0.012
const FLOOR_WINDOW_SIZE = 25
const FAST_CALIBRATION_ALPHA = 0.42
const STEADY_FLOOR_ALPHA = 0.1
const FLOOR_PERCENTILE_RATIO = 0.25
const CALIBRATION_SETTLE_FRAMES = 2

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) {
    return INITIAL_NOISE_FLOOR_DB
  }
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * ratio)))
  return sorted[idx] ?? INITIAL_NOISE_FLOOR_DB
}

export class VoiceActivityDetector {
  private sensitivity: VadSensitivity
  private silenceTimeoutMs: number
  private thresholdOffsetDb: number
  private minSpeechDurationOverrideMs?: number
  private minContiguousVoicedOverrideMs?: number
  private maxUtteranceMs: number
  private onsetFramesOverride?: number
  private shortDiscardSilenceMs: number
  private tailPaddingMs: number

  private phase: VadPhase = 'armed'
  private noiseFloorDb = INITIAL_NOISE_FLOOR_DB
  private floorWindow: number[] = []
  private fastCalibrationRemainingMs = 0
  private calibrationFramesSeen = 0
  private onsetCount = 0
  private onsetAccumMs = 0
  private voicedDurationMs = 0
  private currentVoicedRunMs = 0
  private maxContiguousVoicedMs = 0
  private unvoicedDipFrames = 0
  private captureDurationMs = 0
  private silenceMs = 0
  private manualForced = false

  constructor(config: VadConfig) {
    this.sensitivity = config.sensitivity
    this.silenceTimeoutMs = config.silenceTimeoutMs
    this.thresholdOffsetDb = clamp(config.thresholdOffsetDb ?? 0, -8, 8)
    this.minSpeechDurationOverrideMs = config.minSpeechDurationMs
    this.minContiguousVoicedOverrideMs = config.minContiguousVoicedMs
    this.maxUtteranceMs = config.maxUtteranceMs ?? DEFAULT_VAD_MAX_UTTERANCE_MS
    this.onsetFramesOverride = config.onsetFrames
    this.shortDiscardSilenceMs =
      config.shortDiscardSilenceMs ?? DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS
    this.tailPaddingMs = config.tailPaddingMs ?? DEFAULT_VAD_TAIL_PADDING_MS
  }

  private getPreset(): VadSensitivityPreset {
    return VAD_SENSITIVITY_PRESETS[this.sensitivity]
  }

  private getEffectiveOnsetFrames(): number {
    return this.onsetFramesOverride ?? this.getPreset().onsetFrames
  }

  private getEffectiveMinVoicedMs(): number {
    return this.minSpeechDurationOverrideMs ?? this.getPreset().minVoicedMs
  }

  private getEffectiveMinContiguousMs(): number {
    return this.minContiguousVoicedOverrideMs ?? this.getPreset().minContiguousVoicedMs
  }

  updateConfig(patch: Partial<VadConfig>): void {
    if (patch.sensitivity !== undefined) {
      this.sensitivity = patch.sensitivity
    }
    if (patch.silenceTimeoutMs !== undefined) {
      this.silenceTimeoutMs = patch.silenceTimeoutMs
    }
    if (patch.thresholdOffsetDb !== undefined) {
      this.thresholdOffsetDb = clamp(patch.thresholdOffsetDb, -8, 8)
    }
    if (patch.minSpeechDurationMs !== undefined) {
      this.minSpeechDurationOverrideMs = patch.minSpeechDurationMs
    }
    if (patch.minContiguousVoicedMs !== undefined) {
      this.minContiguousVoicedOverrideMs = patch.minContiguousVoicedMs
    }
    if (patch.maxUtteranceMs !== undefined) {
      this.maxUtteranceMs = patch.maxUtteranceMs
    }
    if (patch.onsetFrames !== undefined) {
      this.onsetFramesOverride = patch.onsetFrames
    }
    if (patch.shortDiscardSilenceMs !== undefined) {
      this.shortDiscardSilenceMs = patch.shortDiscardSilenceMs
    }
    if (patch.tailPaddingMs !== undefined) {
      this.tailPaddingMs = patch.tailPaddingMs
    }
  }

  reset(resetNoiseFloor = false): void {
    this.phase = 'armed'
    this.onsetCount = 0
    this.onsetAccumMs = 0
    this.voicedDurationMs = 0
    this.currentVoicedRunMs = 0
    this.maxContiguousVoicedMs = 0
    this.unvoicedDipFrames = 0
    this.captureDurationMs = 0
    this.silenceMs = 0
    this.manualForced = false
    if (resetNoiseFloor) {
      this.noiseFloorDb = INITIAL_NOISE_FLOOR_DB
      this.floorWindow = []
      this.fastCalibrationRemainingMs = 0
      this.calibrationFramesSeen = 0
    }
  }

  /**
   * Rapidly re-learns the ambient noise baseline (e.g. for 500 ms right after TTS playback ends)
   * so speaker tail reverb or elevated room/fan noise cannot falsely trigger capture.
   */
  beginFastNoiseCalibration(durationMs = 500): void {
    this.reset(true)
    this.fastCalibrationRemainingMs = Math.max(0, Math.round(durationMs))
    this.calibrationFramesSeen = 0
  }

  forceBeginSpeaking(): void {
    this.phase = 'speaking'
    this.manualForced = true
    this.onsetCount = 0
    this.onsetAccumMs = 0
    this.voicedDurationMs = 0
    this.currentVoicedRunMs = 0
    this.maxContiguousVoicedMs = 0
    this.unvoicedDipFrames = 0
    this.captureDurationMs = 0
    this.silenceMs = 0
  }

  setManualForced(forced: boolean): void {
    this.manualForced = forced
  }

  getThresholds(): { startDb: number; holdDb: number; noiseFloorDb: number } {
    const preset = this.getPreset()
    const baseStart = Math.max(preset.minAbsDb, this.noiseFloorDb + preset.marginDb)
    const startDb = clamp(
      baseStart + this.thresholdOffsetDb,
      MIN_START_THRESHOLD_DB,
      MAX_START_THRESHOLD_DB
    )
    const holdDb = startDb - preset.holdHysteresisDb
    return { startDb, holdDb, noiseFloorDb: this.noiseFloorDb }
  }

  /** Parameters passed to native VoiceAudioRecorder for secondary pre-encode PCM validation. */
  getBufferValidationConfig(skipValidation = false): VadBufferValidationConfig {
    const preset = this.getPreset()
    const { holdDb } = this.getThresholds()
    return {
      validateSpeech: !skipValidation,
      minVoicedMs: Math.max(300, this.getEffectiveMinVoicedMs() - 40),
      minVoiceBandDb: Math.round((holdDb - 2) * 10) / 10,
      minVoiceBandRatio: Math.max(0.28, Math.round((preset.minVoiceBandRatio - 0.04) * 100) / 100),
      maxCrestFactor: Math.round((preset.maxCrestFactor + 1) * 10) / 10,
      maxZcr: Math.min(0.48, Math.round((preset.maxZcr + 0.04) * 100) / 100)
    }
  }

  getPhase(): VadPhase {
    return this.phase
  }

  private passesSpectralSpeechGate(frame: VadFrameInput): boolean {
    const preset = this.getPreset()
    if (
      typeof frame.voiceBandRatio === 'number' &&
      Number.isFinite(frame.voiceBandRatio) &&
      frame.voiceBandRatio < preset.minVoiceBandRatio
    ) {
      return false
    }
    if (
      typeof frame.crestFactor === 'number' &&
      Number.isFinite(frame.crestFactor) &&
      frame.crestFactor > preset.maxCrestFactor
    ) {
      return false
    }
    if (
      typeof frame.zcr === 'number' &&
      Number.isFinite(frame.zcr) &&
      (frame.zcr < MIN_SPEECH_ZCR || frame.zcr > preset.maxZcr)
    ) {
      return false
    }
    return true
  }

  private updateNoiseFloorSample(effectiveDb: number, crestFactor: number | undefined): void {
    // Exclude sharp impulsive knocks/taps from skewing the steady floor estimate.
    if (typeof crestFactor === 'number' && Number.isFinite(crestFactor) && crestFactor > 7.5) {
      return
    }
    const bounded = clamp(effectiveDb, MIN_NOISE_FLOOR_DB, MAX_NOISE_FLOOR_DB)
    this.floorWindow.push(bounded)
    if (this.floorWindow.length > FLOOR_WINDOW_SIZE) {
      this.floorWindow.shift()
    }
    const target = percentile(this.floorWindow, FLOOR_PERCENTILE_RATIO)
    const fast = this.fastCalibrationRemainingMs > 0 || this.floorWindow.length <= 5
    const alpha = fast ? FAST_CALIBRATION_ALPHA : STEADY_FLOOR_ALPHA
    this.noiseFloorDb = clamp(
      this.noiseFloorDb + alpha * (target - this.noiseFloorDb),
      MIN_NOISE_FLOOR_DB,
      MAX_NOISE_FLOOR_DB
    )
  }

  private hasQualifiedSpeech(): boolean {
    return (
      this.voicedDurationMs >= this.getEffectiveMinVoicedMs() &&
      this.maxContiguousVoicedMs >= this.getEffectiveMinContiguousMs()
    )
  }

  feed(frame: VadFrameInput): VadDecision {
    const frameMs = Math.max(1, Math.round(frame.frameMs))
    const rawDb = clamp(Number.isFinite(frame.rmsDb) ? frame.rmsDb : -60, -60, 0)
    const effectiveDb =
      typeof frame.voiceBandDb === 'number' && Number.isFinite(frame.voiceBandDb)
        ? clamp(frame.voiceBandDb, -60, 0)
        : rawDb
    const spectralOk = this.passesSpectralSpeechGate(frame)
    const { holdDb } = this.getThresholds()

    if (this.phase === 'armed') {
      const calibrating = this.fastCalibrationRemainingMs > 0
      if (calibrating) {
        this.fastCalibrationRemainingMs = Math.max(0, this.fastCalibrationRemainingMs - frameMs)
        this.calibrationFramesSeen += 1
        // Absorb ambient/tail energy quickly during post-playback calibration; skip only strong clear speech.
        const isStrongClearSpeech = spectralOk && effectiveDb > -16
        if (!isStrongClearSpeech) {
          this.updateNoiseFloorSample(effectiveDb, frame.crestFactor)
        }
        // Hold first 2 frames (~120 ms) while seeding room floor so noisy startups never instant-trigger.
        if (this.calibrationFramesSeen <= CALIBRATION_SETTLE_FRAMES) {
          this.onsetCount = 0
          this.onsetAccumMs = 0
          const updated = this.getThresholds()
          return {
            action: 'none',
            phase: 'armed',
            thresholdDb: updated.startDb,
            noiseFloorDb: this.noiseFloorDb,
            speechDurationMs: 0,
            captureDurationMs: 0
          }
        }
      }

      const activeThresholds = this.getThresholds()
      if (spectralOk && effectiveDb >= activeThresholds.startDb) {
        this.onsetCount += 1
        this.onsetAccumMs += frameMs
        if (this.onsetCount >= this.getEffectiveOnsetFrames()) {
          this.phase = 'speaking'
          this.manualForced = false
          this.voicedDurationMs = this.onsetAccumMs
          this.currentVoicedRunMs = this.onsetAccumMs
          this.maxContiguousVoicedMs = this.onsetAccumMs
          this.unvoicedDipFrames = 0
          this.captureDurationMs = this.onsetAccumMs
          this.silenceMs = 0
          this.onsetCount = 0
          this.onsetAccumMs = 0
          return {
            action: 'begin_capture',
            phase: 'speaking',
            thresholdDb: activeThresholds.startDb,
            noiseFloorDb: this.noiseFloorDb,
            speechDurationMs: this.voicedDurationMs
          }
        }
        return {
          action: 'none',
          phase: 'armed',
          thresholdDb: activeThresholds.startDb,
          noiseFloorDb: this.noiseFloorDb,
          speechDurationMs: 0,
          captureDurationMs: 0
        }
      }

      // Non-speech frame (quiet, low-freq hum/knock, high-freq hiss, steady street/fan noise):
      // clear transient onset counter and keep tracking the steady ambient floor.
      this.onsetCount = 0
      this.onsetAccumMs = 0
      if (!calibrating) {
        this.updateNoiseFloorSample(effectiveDb, frame.crestFactor)
      }
      const updated = this.getThresholds()
      return {
        action: 'none',
        phase: 'armed',
        thresholdDb: updated.startDb,
        noiseFloorDb: this.noiseFloorDb,
        speechDurationMs: 0,
        captureDurationMs: 0
      }
    }

    // phase === 'speaking'
    const reportedDur =
      typeof frame.captureDurationMs === 'number' && frame.captureDurationMs > 0
        ? frame.captureDurationMs
        : 0
    this.captureDurationMs = Math.max(this.captureDurationMs + frameMs, reportedDur)

    if (this.captureDurationMs >= this.maxUtteranceMs) {
      const durationMs = this.captureDurationMs
      const speechDurationMs = this.voicedDurationMs
      const qualified = this.manualForced || this.hasQualifiedSpeech()
      this.reset(false)
      if (!qualified) {
        return {
          action: 'discard',
          reason: 'noise_rejected',
          phase: 'armed',
          speechDurationMs
        }
      }
      return {
        action: 'commit',
        reason: 'max_duration',
        phase: 'armed',
        durationMs,
        speechDurationMs,
        trimTrailingSilenceMs: 0
      }
    }

    if (spectralOk && effectiveDb >= holdDb) {
      this.voicedDurationMs += frameMs
      this.currentVoicedRunMs += frameMs
      this.unvoicedDipFrames = 0
      if (this.currentVoicedRunMs > this.maxContiguousVoicedMs) {
        this.maxContiguousVoicedMs = this.currentVoicedRunMs
      }
      this.silenceMs = 0
      return {
        action: 'none',
        phase: 'speaking',
        thresholdDb: holdDb,
        noiseFloorDb: this.noiseFloorDb,
        speechDurationMs: this.voicedDurationMs,
        captureDurationMs: this.captureDurationMs
      }
    }

    this.silenceMs += frameMs
    if (this.currentVoicedRunMs > 0) {
      // Allow a single 1-frame voiceless consonant dip inside a word without breaking the cluster.
      this.unvoicedDipFrames += 1
      if (this.unvoicedDipFrames > 1) {
        this.currentVoicedRunMs = 0
        this.unvoicedDipFrames = 0
      }
    }

    // Drop short noises, bumps, or scattered spikes promptly instead of waiting for silenceTimeoutMs.
    if (
      !this.manualForced &&
      !this.hasQualifiedSpeech() &&
      this.silenceMs >= this.shortDiscardSilenceMs
    ) {
      const speechDurationMs = this.voicedDurationMs
      const reason =
        speechDurationMs >= this.getEffectiveMinVoicedMs() ? 'noise_rejected' : 'too_short'
      this.reset(false)
      return {
        action: 'discard',
        reason,
        phase: 'armed',
        speechDurationMs
      }
    }

    if (!this.manualForced && this.silenceMs >= this.silenceTimeoutMs) {
      const durationMs = this.captureDurationMs
      const speechDurationMs = this.voicedDurationMs
      const trimTrailingSilenceMs = Math.max(0, this.silenceMs - this.tailPaddingMs)
      const qualified = this.hasQualifiedSpeech()
      this.reset(false)
      if (!qualified) {
        return {
          action: 'discard',
          reason:
            speechDurationMs >= this.getEffectiveMinVoicedMs() ? 'noise_rejected' : 'too_short',
          phase: 'armed',
          speechDurationMs
        }
      }
      return {
        action: 'commit',
        reason: 'silence',
        phase: 'armed',
        durationMs,
        speechDurationMs,
        trimTrailingSilenceMs
      }
    }

    return {
      action: 'none',
      phase: 'speaking',
      thresholdDb: holdDb,
      noiseFloorDb: this.noiseFloorDb,
      speechDurationMs: this.voicedDurationMs,
      captureDurationMs: this.captureDurationMs
    }
  }
}

export function formatAudioByteSize(byteLength: number): string {
  if (!Number.isFinite(byteLength) || byteLength <= 0) {
    return ''
  }
  if (byteLength >= 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`
  }
  if (byteLength >= 1024) {
    return `${Math.round(byteLength / 1024)} KB`
  }
  return `${Math.round(byteLength)} B`
}

export function formatRawAudioVoicePrompt(
  hostPath: string,
  durationMs?: number,
  byteLength?: number
): string {
  const meta: string[] = []
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    meta.push(`${(durationMs / 1000).toFixed(1)}s`)
  }
  if (typeof byteLength === 'number' && Number.isFinite(byteLength) && byteLength > 0) {
    const sizeText = formatAudioByteSize(byteLength)
    if (sizeText) {
      meta.push(sizeText)
    }
  }
  const header = meta.length > 0 ? `听原声 · ${meta.join(' · ')}：` : '听原声：'
  return `${header}\n${hostPath}`
}

export function normalizeRecorderDbToMeterRatio(rmsDb: number): number {
  if (!Number.isFinite(rmsDb)) {
    return 0.04
  }
  return clamp((rmsDb + 60) / 54, 0.04, 1)
}
