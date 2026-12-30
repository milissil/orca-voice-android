import type { VadSensitivity } from '../types'

export type VadPhase = 'armed' | 'speaking'

export type VadConfig = {
  sensitivity: VadSensitivity
  silenceTimeoutMs: number
  thresholdOffsetDb?: number
  minSpeechDurationMs?: number
  minContiguousVoicedMs?: number
  maxUtteranceMs?: number
  onsetFrames?: number
  shortDiscardSilenceMs?: number
  tailPaddingMs?: number
}

export type VadFrameInput = {
  rmsDb: number
  voiceBandDb?: number
  voiceBandRatio?: number
  zcr?: number
  crestFactor?: number
  frameMs: number
  captureDurationMs?: number
}

export type VadDecision =
  | {
      action: 'none'
      phase: VadPhase
      thresholdDb: number
      noiseFloorDb: number
      speechDurationMs: number
      captureDurationMs: number
    }
  | {
      action: 'begin_capture'
      phase: 'speaking'
      thresholdDb: number
      noiseFloorDb: number
      speechDurationMs: number
    }
  | {
      action: 'discard'
      reason: 'too_short' | 'noise_rejected'
      phase: 'armed'
      speechDurationMs: number
    }
  | {
      action: 'commit'
      reason: 'silence' | 'max_duration'
      phase: 'armed'
      durationMs: number
      speechDurationMs: number
      trimTrailingSilenceMs: number
    }

export type VadBufferValidationConfig = {
  validateSpeech: boolean
  minVoicedMs: number
  minVoiceBandDb: number
  minVoiceBandRatio: number
  maxCrestFactor: number
  maxZcr: number
}

export type VadSensitivityPreset = {
  id: VadSensitivity
  label: string
  shortLabel: string
  description: string
  minAbsDb: number
  marginDb: number
  holdHysteresisDb: number
  onsetFrames: number
  minVoicedMs: number
  minContiguousVoicedMs: number
  minVoiceBandRatio: number
  maxCrestFactor: number
  maxZcr: number
}

export const VAD_SENSITIVITY_PRESETS: Record<VadSensitivity, VadSensitivityPreset> = {
  high: {
    id: 'high',
    label: '灵敏 (轻声)',
    shortLabel: '灵敏',
    description: '安静室内或低增益麦克风轻声说话也能触发',
    minAbsDb: -46,
    marginDb: 7,
    holdHysteresisDb: 3.5,
    onsetFrames: 3,
    minVoicedMs: 360,
    minContiguousVoicedMs: 180,
    minVoiceBandRatio: 0.34,
    maxCrestFactor: 10.5,
    maxZcr: 0.44
  },
  medium: {
    id: 'medium',
    label: '标准 (默认)',
    shortLabel: '标准',
    description: '靠人声频带与持续帧抗轻碰底噪，不卡死正常音量',
    minAbsDb: -42,
    marginDb: 9.5,
    holdHysteresisDb: 3.5,
    onsetFrames: 4,
    minVoicedMs: 420,
    minContiguousVoicedMs: 240,
    minVoiceBandRatio: 0.42,
    maxCrestFactor: 8.8,
    maxZcr: 0.38
  },
  low: {
    id: 'low',
    label: '防噪 (嘈杂)',
    shortLabel: '防噪',
    description: '动态跟踪风扇/街道/键盘底噪，强过滤非人声与敲击',
    minAbsDb: -36,
    marginDb: 13,
    holdHysteresisDb: 3,
    onsetFrames: 5,
    minVoicedMs: 480,
    minContiguousVoicedMs: 300,
    minVoiceBandRatio: 0.5,
    maxCrestFactor: 7.5,
    maxZcr: 0.34
  }
}

export const DEFAULT_VAD_MIN_SPEECH_MS = 420
export const DEFAULT_VAD_MAX_UTTERANCE_MS = 60_000
export const DEFAULT_VAD_ONSET_FRAMES = 4
export const DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS = 420
export const DEFAULT_VAD_TAIL_PADDING_MS = 250
