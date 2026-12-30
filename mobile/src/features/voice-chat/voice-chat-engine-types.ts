import type { VoiceChatRecorderDriver } from './audio/voice-audio-delivery'
import type { TtsPlaybackQueue } from './tts/tts-playback-queue'
import type { AudioFocusPauseState, RecorderPhase, VoiceChatState } from './types'

export const VOICE_ECHO_GUARD_COOLDOWN_MS = 750
export const VOICE_POST_PLAYBACK_CALIBRATION_MS = 500
export const VOICE_START_CALIBRATION_MS = 240
export const VOICE_INTERRUPT_RESTART_DELAY_MS = 180
export const VOICE_REPLY_WAIT_TIMEOUT_MS = 65_000
export const MIC_SILENT_WARNING_MS = 3_600
export const MIC_SILENT_WARNING_TEXT = '未收到麦克风声音，可能被录屏/其他应用占用或权限受限'
export const MAX_RECORDER_RETRIES = 3

export const RECORDER_MONITOR_OPTIONS = {
  sampleRate: 16_000,
  preRollMs: 500,
  levelIntervalMs: 60,
  hardMaxCaptureMs: 65_000
} as const

export type VoiceChatEngineSnapshot = {
  enabled: boolean
  state: VoiceChatState
  recorderPhase: RecorderPhase
  captureDurationMs: number
  isPreviewing: boolean
  muted: boolean
  backgroundCallActive: boolean
  audioFocusPaused: AudioFocusPauseState
  callStartedAtMs: number | null
  canRetryLastAudio: boolean
  lastSentSummary: string
  lastReplyText: string
  speakingText: string
  speakingMessageId: string | null
  messageSpeakNotice: string | null
  activeProviderId: string | null
  fallbackNotice: string | null
  errorMessage: string | null
  micSilentWarning: string | null
  micPermissionDeniedPermanently: boolean
  rmsDb: number
  voiceBandDb: number
  thresholdDb: number
  noiseFloorDb: number
}

export const INITIAL_ENGINE_SNAPSHOT: VoiceChatEngineSnapshot = {
  enabled: false,
  state: 'off',
  recorderPhase: 'idle',
  captureDurationMs: 0,
  isPreviewing: false,
  muted: false,
  backgroundCallActive: false,
  audioFocusPaused: 'none',
  callStartedAtMs: null,
  canRetryLastAudio: false,
  lastSentSummary: '',
  lastReplyText: '',
  speakingText: '',
  speakingMessageId: null,
  messageSpeakNotice: null,
  activeProviderId: null,
  fallbackNotice: null,
  errorMessage: null,
  micSilentWarning: null,
  micPermissionDeniedPermanently: false,
  rmsDb: -60,
  voiceBandDb: -60,
  thresholdDb: -42,
  noiseFloorDb: -52
}

export type VoiceChatEngineDeps = {
  isPlatformSupported: () => boolean
  getNativeDriver: () => VoiceChatRecorderDriver | null
  getAppState: () => string
  playbackQueue: Pick<TtsPlaybackQueue, 'enqueue' | 'stopAll' | 'isBusy' | 'dispose'>
  onKeepAwakeChange?: (active: boolean) => void
  onBackgroundCallActiveChange?: (active: boolean) => void
  onSnapshot?: (snapshot: VoiceChatEngineSnapshot) => void
}
