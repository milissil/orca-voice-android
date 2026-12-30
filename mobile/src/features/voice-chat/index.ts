export { VoiceChatOverlay, type VoiceChatOverlayProps } from './components/VoiceChatOverlay'
export {
  VoiceChatShellOverlay,
  type VoiceChatShellOverlayProps
} from './components/VoiceChatShellOverlay'
export { VoiceAudioMessageBubble } from './components/VoiceAudioMessageBubble'
export {
  computeVoiceBubbleWidthDp,
  parseRawAudioVoiceMessage,
  RAW_AUDIO_MESSAGE_REGEX,
  type ParsedRawAudioVoiceMessage
} from './audio/voice-audio-bubble-parser'
export {
  createNativeVoiceAudioCacheStorage,
  hashVoiceAudioCacheKey,
  VOICE_AUDIO_CACHE_MAX_BYTES,
  VOICE_AUDIO_CACHE_MAX_ENTRIES,
  VoiceAudioLruCache
} from './audio/voice-audio-cache'
export {
  fetchRemoteVoiceAudioBase64,
  VoiceAudioBubblePlayer
} from './audio/voice-audio-bubble-player'
export {
  nativeVoiceAudioBubblePlayer,
  nativeVoiceAudioCache
} from './audio/native-voice-audio-bubble-runtime'
export {
  VoiceActivityDetector,
  formatRawAudioVoicePrompt,
  normalizeRecorderDbToMeterRatio,
  VAD_SENSITIVITY_PRESETS
} from './audio/voice-vad'
export {
  clearVoiceDiag,
  formatVoiceDiagLog,
  getVoiceDiagEntries,
  logVoiceDiag
} from './diagnostics/voice-chat-diagnostics'
export {
  parseVoiceChatHref,
  resolveVoiceChatShellTarget,
  voiceChatRouteTargetKey,
  type VoiceChatRouteTarget
} from './session/voice-chat-route-target'
export { TtsProviderRegistry } from './tts/tts-provider'
export { EdgeTtsProvider } from './tts/edge-tts-provider'
export {
  DEFAULT_EDGE_TTS_RELAY_PORT,
  deriveEdgeTtsRelayUrlFromHostEndpoint,
  RelayEdgeTtsProvider,
  resolveEffectiveEdgeTtsRelayUrl
} from './tts/relay-edge-tts-provider'
export { SystemTtsProvider } from './tts/system-tts-provider'
export {
  createNativeEdgeTtsProvider,
  createNativeSystemTtsProvider
} from './tts/native-tts-drivers'
export {
  buildEdgeTtsWebSocketRequest,
  generateSecMsGecV2,
  parseClockSkewSeconds,
  parseEdgeBinaryAudioFrame
} from './tts/edge-tts-protocol'
export { cleanMarkdownForSpeech, StreamingSentenceSplitter } from './tts/speech-text-cleaner'
export { TtsPlaybackQueue } from './tts/tts-playback-queue'
export { VoiceChatEngine } from './voice-chat-engine'
export type {
  RecorderPhase,
  TtsAudioAsset,
  TtsProvider,
  TtsProviderId,
  TtsSynthesizeRequest,
  TtsVoicePreset,
  VadSensitivity,
  VoiceChatSessionTarget,
  VoiceChatSettings,
  VoiceChatState
} from './types'
