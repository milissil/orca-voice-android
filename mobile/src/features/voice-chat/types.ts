import type { ExecutionHostId } from '../../../../src/shared/execution-host/execution-host'
import type { BackgroundCallPermissionsStatus } from '../../../modules/orca-voice-chat/src/index'

export type VoiceChatState =
  | 'off'
  | 'listening'
  | 'sending'
  | 'waiting_reply'
  | 'speaking'
  | 'error'

export type RecorderPhase = 'idle' | 'armed' | 'capturing'

export type AudioFocusPauseState = 'none' | 'transient' | 'permanent'

export type VadSensitivity = 'high' | 'medium' | 'low'

export type VoiceCaptureMode = 'hands_free' | 'ptt' | 'manual'
export type VoiceSendMode = 'manual' | 'ptt'

export type TtsProviderId = 'edge' | 'system'

export type TtsVoicePreset = {
  id: string
  label: string
  description: string
  locale: string
}

export type VoiceChatSettings = {
  providerId: TtsProviderId
  edgeVoice: string
  speechRate: number
  sttLocale: string
  silenceTimeoutMs: number
  vadSensitivity: VadSensitivity
  /** Manual threshold nudge in dB (-6 to +6); negative makes quiet/low-gain mics trigger easier. */
  vadThresholdOffsetDb: number
  captureMode: VoiceCaptureMode
  /** Persisted send style (`manual` tap-to-record default or `ptt` hold-to-talk), never overwritten by hands-free calls. */
  preferredSendMode: VoiceSendMode
  /** Keep continuous listening/TTS alive in a system floating bubble when switching to other apps. */
  backgroundFloatingCallEnabled: boolean
  autoFallbackToSystemTts: boolean
  /** Empty string = auto-derive `http://<pairedHostIp>:1235`; `"off"` = direct phone Edge-TTS only; or custom base URL. */
  ttsRelayUrl: string
}

export type TtsSynthesizeRequest = {
  text: string
  voice: string
  locale: string
  rate: number
  pitch?: string
  requestId: string
  timeoutMs?: number
}

export type TtsAudioAsset =
  | {
      kind: 'file'
      uri: string
      providerId: string
      bytes: number
      deleteAfterPlay: boolean
    }
  | {
      kind: 'system-tts'
      text: string
      locale: string
      rate: number
      providerId: string
    }

export interface TtsProvider {
  readonly id: string
  readonly displayName: string
  readonly requiresNetwork: boolean
  synthesize(request: TtsSynthesizeRequest): Promise<TtsAudioAsset>
  cancel?(requestId: string): void
}

export type VoiceChatSessionTarget =
  | {
      kind: 'structured'
      tabId: string
      title: string
      sessionId: string
      agent: string
    }
  | {
      kind: 'terminal'
      tabId: string
      title: string
      parentTabId?: string
      leafId?: string
      terminalHandle: string
      agent: string | null
      nativeSessionId: string | null
      transcriptPath: string | null
    }

export type UseVoiceChatLoopArgs = {
  hostId: string
  worktreeId?: string
  executionHost?: ExecutionHostId
  paneKey?: string
  environmentId?: string
  directSessionId?: string
  directSessionTitle?: string
}

export type VoiceChatController = {
  supported: boolean
  enabled: boolean
  state: VoiceChatState
  recorderPhase: RecorderPhase
  captureDurationMs: number
  isPreviewing: boolean
  muted: boolean
  backgroundCallActive: boolean
  audioFocusPaused: AudioFocusPauseState
  backgroundPermissions: BackgroundCallPermissionsStatus | null
  callStartedAtMs: number | null
  canRetryLastAudio: boolean
  settings: VoiceChatSettings
  autoRelayUrl: string | null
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
  targets: readonly VoiceChatSessionTarget[]
  activeTarget: VoiceChatSessionTarget | null
  connected: boolean
  toggleEnabled: () => Promise<void>
  startInMode: (mode: VoiceCaptureMode) => Promise<void>
  stopVoiceChat: () => void
  toggleMute: () => void
  resumeFromAudioFocusPause: () => void
  interruptAndListen: () => void
  forceStartCapture: () => void
  finishCurrentUtterance: () => void
  cancelCurrentUtterance: () => void
  beginHoldToTalk: () => boolean
  commitHoldToTalk: () => void
  cancelHoldToTalk: () => void
  beginQuickOrbHold: () => Promise<boolean>
  commitQuickOrbHold: () => void
  cancelQuickOrbHold: () => void
  retryLastFailedAudio: () => void
  refreshBackgroundPermissions: () => Promise<void>
  openOverlayPermissionSettings: () => void
  openAppDetailsSettings: () => void
  requestNotificationPermission: () => Promise<void>
  requestIgnoreBatteryOptimizations: () => void
  minimizeToSystemOverlay: () => void
  selectTarget: (tabId: string) => void
  updateSettings: (patch: Partial<VoiceChatSettings>) => void
  resetSettings: () => void
  previewVoice: (overrideVoiceId?: string) => void
  replayLastReply: () => void
  stopSpeakingMessage: () => void
  clearMessageSpeakNotice: () => void
  setUiMetersVisible: (visible: boolean) => void
}
