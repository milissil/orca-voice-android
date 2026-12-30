import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core'

export type VoiceChatPermissionResponse = {
  granted: boolean
  canAskAgain?: boolean
  status?: string
}

export type BackgroundCallPermissionsStatus = {
  recordAudioGranted: boolean
  overlayGranted: boolean
  notificationsGranted: boolean
  batteryOptimizationIgnored: boolean
  androidApiLevel: number
}

export type FloatingBubbleMode = 'call' | 'standby'

export type FloatingBubblePhase =
  | 'standby'
  | 'listening'
  | 'capturing'
  | 'sending'
  | 'waiting_reply'
  | 'speaking'
  | 'muted'
  | 'focus_paused'
  | 'disconnected'
  | 'error'

export type BackgroundCallServiceOptions = {
  mode?: FloatingBubbleMode
  phase?: FloatingBubblePhase
  muted?: boolean
  focusPaused?: boolean
  callStartedAtMs?: number
  botName?: string
  statusHint?: string
  hasLastReply?: boolean
  rmsLevel?: number
  showOverlay?: boolean
}

export type StartBackgroundCallServiceResult = {
  started: boolean
  overlayGranted: boolean
  error?: string | null
}

export type StartListeningOptions = {
  locale?: string
  silenceTimeoutMs?: number
  possibleSilenceTimeoutMs?: number
  preferOffline?: boolean
}

export type StartListeningResult = {
  started: boolean
  error?: string | null
}

export type StartRecorderMonitoringOptions = {
  sampleRate?: number
  preRollMs?: number
  levelIntervalMs?: number
  hardMaxCaptureMs?: number
  startImmediatelyCapturing?: boolean
}

export type StartRecorderMonitoringResult = {
  started: boolean
  capturing?: boolean
  sampleRate?: number
  audioSource?: string
  nsEnabled?: boolean
  agcDisabled?: boolean
  error?: string | null
}

export type BeginRecorderCaptureResult = {
  capturing: boolean
  error?: string | null
}

export type FinishRecorderCaptureOptions = {
  trimTrailingSilenceMs?: number
  validateSpeech?: boolean
  minVoicedMs?: number
  minVoiceBandDb?: number
  minVoiceBandRatio?: number
  maxCrestFactor?: number
  maxZcr?: number
}

export type FinishRecorderCaptureResult =
  | {
      ok: true
      path: string
      uri: string
      fileName: string
      mimeType: string
      format: 'm4a' | 'wav'
      bytes: number
      durationMs: number
      voicedMs?: number | null
      avgVoiceDb?: number | null
    }
  | {
      ok: false
      error: string
      voicedMs?: number
      maxClusterMs?: number
      avgVoiceDb?: number
    }

export type ReadAudioFileBase64Result =
  | {
      ok: true
      base64: string
      bytes: number
    }
  | {
      ok: false
      error: string
    }

export type FetchEdgeTtsAudioOptions = {
  requestId: string
  url: string
  headers: Record<string, string>
  configMessage: string
  ssmlMessage: string
  timeoutMs?: number
}

export type FetchRelayTtsAudioOptions = {
  requestId: string
  url: string
  jsonBody: string
  timeoutMs?: number
}

export type FetchEdgeTtsAudioResult =
  | { ok: true; uri: string; bytes: number; chunks: number }
  | {
      ok: false
      statusCode: number
      serverDate?: string | null
      cancelled?: boolean
      error: string
    }

export type PlaybackResult = {
  completed: boolean
  interrupted?: boolean
  error?: string
}

export type SpeakSystemTtsOptions = {
  text: string
  locale?: string
  rate?: number
  utteranceId?: string
}

export type SttRmsEvent = { rmsDb: number }
export type SttPartialEvent = { text: string }
export type SttFinalEvent = { text: string; alternatives: string[] }
export type SttErrorEvent = { code: number; reason: string; recoverable: boolean }

export type RecorderLevelEvent = {
  rmsDb: number
  voiceBandDb?: number
  voiceBandRatio?: number
  zcr?: number
  crestFactor?: number
  peakNorm: number
  allZero?: boolean
  isCapturing: boolean
  captureDurationMs: number
  frameMs: number
}

export type RecorderMaxDurationEvent = {
  durationMs: number
}

export type RecorderErrorEvent = {
  reason: string
}

export type AudioFocusLostEvent = {
  reason: string
}

export type AudioFocusChangedEvent = {
  state: 'loss' | 'loss_transient' | 'gain'
  reason: string
}

export type FloatingBubbleAction =
  | 'toggle_mute'
  | 'replay'
  | 'resume_focus'
  | 'hangup'
  | 'open_app'
  | 'quick_hold_start'
  | 'quick_hold_commit'
  | 'quick_hold_cancel'

export type FloatingBubbleActionEvent = {
  action: FloatingBubbleAction
}

export type BackgroundServiceStateEvent = {
  running: boolean
  overlayVisible: boolean
  error?: string | null
}

export type BackgroundServiceDiagEvent = {
  stage: string
  detail: string
}

export type WebMessageSpeakRequestEvent = {
  messageId: string
  text: string
  isAudioRef: boolean
}

export type WebAudioBubbleToggleEvent = {
  bubbleKey: string
  audioPath: string
}

export type WebAudioBubbleStateOptions = {
  activeKey: string | null
  status: 'idle' | 'loading' | 'playing'
  errorKey: string | null
  errorMessage: string | null
}

export type VoiceAudioCacheLookupResult =
  | { hit: true; uri: string; path?: string; bytes: number }
  | { hit: false }

export type VoiceAudioCacheWriteResult =
  | { ok: true; uri: string; path?: string; bytes: number; evictedCount?: number }
  | { ok: false; error: string }

export type InstallWebViewVoiceBridgeResult = {
  installed: boolean
  webViewCount: number
}

export type OrcaVoiceChatEventMap = {
  onSttReady: () => void
  onSttBeginSpeech: () => void
  onSttEndSpeech: () => void
  onSttRms: (event: SttRmsEvent) => void
  onSttPartial: (event: SttPartialEvent) => void
  onSttFinal: (event: SttFinalEvent) => void
  onSttError: (event: SttErrorEvent) => void
  onRecorderLevel: (event: RecorderLevelEvent) => void
  onRecorderMaxDuration: (event: RecorderMaxDurationEvent) => void
  onRecorderError: (event: RecorderErrorEvent) => void
  onAudioFocusLost: (event: AudioFocusLostEvent) => void
  onAudioFocusChanged: (event: AudioFocusChangedEvent) => void
  onFloatingBubbleAction: (event: FloatingBubbleActionEvent) => void
  onBackgroundServiceState: (event: BackgroundServiceStateEvent) => void
  onBackgroundServiceDiag: (event: BackgroundServiceDiagEvent) => void
  onWebMessageSpeakRequest: (event: WebMessageSpeakRequestEvent) => void
  onWebAudioBubbleToggle: (event: WebAudioBubbleToggleEvent) => void
}

export type OrcaVoiceChatNativeModule = {
  isSttAvailable(): boolean
  getMicrophonePermissionAsync(): Promise<VoiceChatPermissionResponse>
  requestMicrophonePermissionAsync(): Promise<VoiceChatPermissionResponse>
  getBackgroundCallPermissionsAsync(): Promise<BackgroundCallPermissionsStatus>
  requestNotificationPermissionAsync(): Promise<VoiceChatPermissionResponse>
  openOverlayPermissionSettings(): boolean
  openNotificationSettings(): boolean
  openAppDetailsSettings(): boolean
  requestIgnoreBatteryOptimizations(): boolean
  startBackgroundCallService(
    options: BackgroundCallServiceOptions
  ): Promise<StartBackgroundCallServiceResult>
  updateBackgroundCallService(options: BackgroundCallServiceOptions): void
  setAppBackgrounded(inBackground: boolean): void
  stopBackgroundCallService(): void
  isBackgroundCallServiceRunning(): boolean
  reacquireCallAudioFocus(): boolean
  moveAppToBackground(): boolean
  installWebViewMessageVoiceBridge(script: string): Promise<InstallWebViewVoiceBridgeResult>
  uninstallWebViewMessageVoiceBridge(): void
  updateWebViewVoicePlayingState(messageId: string | null): void
  updateWebViewAudioBubbleState(options: WebAudioBubbleStateOptions): void
  getVoiceAudioCacheEntry(key: string): Promise<VoiceAudioCacheLookupResult>
  putVoiceAudioCacheBase64(options: {
    key: string
    base64: string
    maxEntries?: number
    maxBytes?: number
  }): Promise<VoiceAudioCacheWriteResult>
  setRecorderLevelProfile(intervalMs: number, enabled: boolean): void
  startListening(options: StartListeningOptions): Promise<StartListeningResult>
  stopListening(): void
  cancelListening(): void
  startRecorderMonitoring(
    options: StartRecorderMonitoringOptions
  ): Promise<StartRecorderMonitoringResult>
  beginRecorderCapture(): BeginRecorderCaptureResult
  discardRecorderCapture(): boolean
  finishRecorderCapture(options: FinishRecorderCaptureOptions): Promise<FinishRecorderCaptureResult>
  stopRecorder(): void
  readAudioFileBase64(pathOrUri: string): Promise<ReadAudioFileBase64Result>
  deleteRecordedAudioFile(pathOrUri: string): boolean
  fetchEdgeTtsAudio(options: FetchEdgeTtsAudioOptions): Promise<FetchEdgeTtsAudioResult>
  fetchRelayTtsAudio(options: FetchRelayTtsAudioOptions): Promise<FetchEdgeTtsAudioResult>
  cancelTtsFetch(requestId: string): void
  cancelAllTtsFetches(): void
  playAudioFile(uri: string, deleteAfterPlay: boolean): Promise<PlaybackResult>
  stopAudio(): void
  isSystemTtsAvailable(): Promise<boolean>
  speakSystemTts(options: SpeakSystemTtsOptions): Promise<PlaybackResult>
  stopSystemTts(): void
  cleanupAudioCache(): void
  addListener<K extends keyof OrcaVoiceChatEventMap>(
    eventName: K,
    listener: OrcaVoiceChatEventMap[K]
  ): EventSubscription
}

/** Null on non-Android platforms, web pages, and Node test runs. */
export const OrcaVoiceChat = requireOptionalNativeModule<OrcaVoiceChatNativeModule>('OrcaVoiceChat')
