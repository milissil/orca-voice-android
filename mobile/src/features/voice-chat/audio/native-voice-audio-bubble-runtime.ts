import { OrcaVoiceChat } from '../../../../modules/orca-voice-chat/src/index'
import { VoiceAudioBubblePlayer } from './voice-audio-bubble-player'
import { createNativeVoiceAudioCacheStorage, VoiceAudioLruCache } from './voice-audio-cache'

export const nativeVoiceAudioCache = new VoiceAudioLruCache({
  storage: createNativeVoiceAudioCacheStorage(() => OrcaVoiceChat)
})

export const nativeVoiceAudioBubblePlayer = new VoiceAudioBubblePlayer({
  cache: nativeVoiceAudioCache,
  getDriver: () => OrcaVoiceChat
})
