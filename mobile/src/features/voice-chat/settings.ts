import { createStoredSetting } from '../../storage/create-stored-setting'
import { VAD_SENSITIVITY_PRESETS } from './audio/voice-vad'
import type {
  TtsProviderId,
  TtsVoicePreset,
  VadSensitivity,
  VoiceCaptureMode,
  VoiceChatSettings,
  VoiceSendMode
} from './types'

export const EDGE_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  {
    id: 'zh-CN-XiaoyiNeural',
    label: '晓伊 (默认)',
    description: '活泼自然女声',
    locale: 'zh-CN'
  },
  {
    id: 'zh-CN-XiaoxiaoNeural',
    label: '晓晓',
    description: '温暖清晰女声',
    locale: 'zh-CN'
  },
  {
    id: 'zh-CN-YunxiNeural',
    label: '云希',
    description: '阳光自然男声',
    locale: 'zh-CN'
  },
  {
    id: 'zh-CN-YunyangNeural',
    label: '云扬',
    description: '沉稳播音男声',
    locale: 'zh-CN'
  },
  {
    id: 'zh-CN-liaoning-XiaobeiNeural',
    label: '晓北',
    description: '东北风趣女声',
    locale: 'zh-CN'
  },
  {
    id: 'en-US-EmmaMultilingualNeural',
    label: 'Emma',
    description: '中英多语自然女声',
    locale: 'en-US'
  }
] as const

export const SPEECH_RATE_OPTIONS: readonly number[] = [0.85, 1, 1.15, 1.3, 1.5]

export function formatSpeechRateLabel(rate: number): string {
  if (!Number.isFinite(rate)) {
    return '1.0x'
  }
  const rounded = Math.round(rate * 100) / 100
  return Number.isInteger(rounded) ? `${rounded.toFixed(1)}x` : `${rounded}x`
}
export const SILENCE_TIMEOUT_OPTIONS: readonly number[] = [1000, 1500, 2000, 2500]
export const VAD_THRESHOLD_OFFSET_OPTIONS: readonly { db: number; label: string }[] = [
  { db: -6, label: '-6dB (更灵敏)' },
  { db: -3, label: '-3dB' },
  { db: 0, label: '0dB (默认)' },
  { db: 3, label: '+3dB' },
  { db: 6, label: '+6dB (更防噪)' }
]
export const VAD_SENSITIVITY_OPTIONS: readonly {
  id: VadSensitivity
  label: string
  description: string
}[] = [VAD_SENSITIVITY_PRESETS.high, VAD_SENSITIVITY_PRESETS.medium, VAD_SENSITIVITY_PRESETS.low]

export const DEFAULT_VOICE_CHAT_SETTINGS: VoiceChatSettings = {
  providerId: 'edge',
  edgeVoice: 'zh-CN-XiaoyiNeural',
  speechRate: 1,
  sttLocale: 'zh-CN',
  silenceTimeoutMs: 1500,
  vadSensitivity: 'medium',
  vadThresholdOffsetDb: 0,
  captureMode: 'manual',
  preferredSendMode: 'manual',
  backgroundFloatingCallEnabled: true,
  autoFallbackToSystemTts: true,
  ttsRelayUrl: ''
}

function isProviderId(value: unknown): value is TtsProviderId {
  return value === 'edge' || value === 'system'
}

function isVadSensitivity(value: unknown): value is VadSensitivity {
  return value === 'high' || value === 'medium' || value === 'low'
}

function isCaptureMode(value: unknown): value is VoiceCaptureMode {
  return value === 'hands_free' || value === 'ptt' || value === 'manual'
}

export function decodeVoiceChatSettings(raw: string | null): VoiceChatSettings {
  if (!raw) {
    return DEFAULT_VOICE_CHAT_SETTINGS
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return DEFAULT_VOICE_CHAT_SETTINGS
    }
    const obj = parsed as Record<string, unknown>
    const providerId = isProviderId(obj.providerId)
      ? obj.providerId
      : DEFAULT_VOICE_CHAT_SETTINGS.providerId
    const edgeVoice =
      typeof obj.edgeVoice === 'string' && obj.edgeVoice.trim().length > 0
        ? obj.edgeVoice.trim()
        : DEFAULT_VOICE_CHAT_SETTINGS.edgeVoice
    const speechRate =
      typeof obj.speechRate === 'number' && Number.isFinite(obj.speechRate)
        ? Math.min(2, Math.max(0.5, obj.speechRate))
        : DEFAULT_VOICE_CHAT_SETTINGS.speechRate
    const sttLocale =
      typeof obj.sttLocale === 'string' && obj.sttLocale.trim().length > 0
        ? obj.sttLocale.trim()
        : DEFAULT_VOICE_CHAT_SETTINGS.sttLocale
    const silenceTimeoutMs =
      typeof obj.silenceTimeoutMs === 'number' && Number.isFinite(obj.silenceTimeoutMs)
        ? Math.min(5000, Math.max(600, Math.round(obj.silenceTimeoutMs)))
        : DEFAULT_VOICE_CHAT_SETTINGS.silenceTimeoutMs
    const vadSensitivity = isVadSensitivity(obj.vadSensitivity)
      ? obj.vadSensitivity
      : DEFAULT_VOICE_CHAT_SETTINGS.vadSensitivity
    const vadThresholdOffsetDb =
      typeof obj.vadThresholdOffsetDb === 'number' && Number.isFinite(obj.vadThresholdOffsetDb)
        ? Math.min(8, Math.max(-8, Math.round(obj.vadThresholdOffsetDb)))
        : DEFAULT_VOICE_CHAT_SETTINGS.vadThresholdOffsetDb
    const captureMode = isCaptureMode(obj.captureMode)
      ? obj.captureMode
      : DEFAULT_VOICE_CHAT_SETTINGS.captureMode
    const preferredSendMode: VoiceSendMode =
      obj.preferredSendMode === 'ptt' || obj.preferredSendMode === 'manual'
        ? obj.preferredSendMode
        : captureMode === 'ptt'
          ? 'ptt'
          : DEFAULT_VOICE_CHAT_SETTINGS.preferredSendMode
    const backgroundFloatingCallEnabled =
      typeof obj.backgroundFloatingCallEnabled === 'boolean'
        ? obj.backgroundFloatingCallEnabled
        : DEFAULT_VOICE_CHAT_SETTINGS.backgroundFloatingCallEnabled
    const autoFallbackToSystemTts =
      typeof obj.autoFallbackToSystemTts === 'boolean'
        ? obj.autoFallbackToSystemTts
        : DEFAULT_VOICE_CHAT_SETTINGS.autoFallbackToSystemTts
    const ttsRelayUrl =
      typeof obj.ttsRelayUrl === 'string'
        ? obj.ttsRelayUrl.trim().slice(0, 256)
        : DEFAULT_VOICE_CHAT_SETTINGS.ttsRelayUrl

    return {
      providerId,
      edgeVoice,
      speechRate,
      sttLocale,
      silenceTimeoutMs,
      vadSensitivity,
      vadThresholdOffsetDb,
      captureMode,
      preferredSendMode,
      backgroundFloatingCallEnabled,
      autoFallbackToSystemTts,
      ttsRelayUrl
    }
  } catch {
    return DEFAULT_VOICE_CHAT_SETTINGS
  }
}

export const voiceChatSettingsStorage = createStoredSetting<VoiceChatSettings>({
  key: 'orca.voiceChat.settings.v1',
  decode: decodeVoiceChatSettings,
  encode: (value) => JSON.stringify(value)
})

export function shouldShowHandsFreeVadSettings(captureMode: VoiceCaptureMode): boolean {
  return captureMode === 'hands_free'
}

/** Preserves user's chosen non-call send style (`manual` tap-to-record by default, or `ptt` if selected). */
export function resolveVoiceSendCaptureMode(
  modeOrSettings: VoiceCaptureMode | Pick<VoiceChatSettings, 'captureMode' | 'preferredSendMode'>
): VoiceSendMode {
  if (typeof modeOrSettings === 'string') {
    return modeOrSettings === 'ptt' ? 'ptt' : 'manual'
  }
  if (modeOrSettings.captureMode === 'ptt' || modeOrSettings.captureMode === 'manual') {
    return modeOrSettings.captureMode
  }
  return modeOrSettings.preferredSendMode === 'ptt' ? 'ptt' : 'manual'
}

/** Applies a settings patch while keeping `preferredSendMode` in sync without letting `hands_free` clobber it. */
export function mergeVoiceChatSettings(
  prev: VoiceChatSettings,
  patch: Partial<VoiceChatSettings>
): VoiceChatSettings {
  const next: VoiceChatSettings = { ...prev, ...patch }
  if (
    patch.preferredSendMode === undefined &&
    (patch.captureMode === 'manual' || patch.captureMode === 'ptt')
  ) {
    next.preferredSendMode = patch.captureMode
  }
  return next
}

export function voiceLocaleForSettings(settings: VoiceChatSettings): string {
  if (settings.providerId === 'edge') {
    const preset = EDGE_VOICE_PRESETS.find((v) => v.id === settings.edgeVoice)
    if (preset) {
      return preset.locale
    }
  }
  return settings.sttLocale || 'zh-CN'
}
