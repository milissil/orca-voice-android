import { OrcaVoiceChat } from '../../../../modules/orca-voice-chat/src/index'
import { EdgeTtsProvider, type EdgeTtsTransport } from './edge-tts-provider'
import { RelayEdgeTtsProvider, type RelayEdgeTtsTransport } from './relay-edge-tts-provider'
import { SystemTtsProvider } from './system-tts-provider'
import type { VoiceAudioPlaybackDriver } from './tts-playback-queue'

export const nativeEdgeTtsTransport: EdgeTtsTransport = {
  fetchAudio: (input) => {
    if (!OrcaVoiceChat) {
      return Promise.resolve({
        ok: false,
        statusCode: 0,
        error: 'native_voice_module_unavailable'
      })
    }
    return OrcaVoiceChat.fetchEdgeTtsAudio(input)
  },
  cancelFetch: (requestId) => {
    OrcaVoiceChat?.cancelTtsFetch(requestId)
  }
}

export const nativeRelayEdgeTtsTransport: RelayEdgeTtsTransport = {
  fetchRelayAudio: (input) => {
    if (!OrcaVoiceChat) {
      return Promise.resolve({
        ok: false,
        statusCode: 0,
        error: 'native_voice_module_unavailable'
      })
    }
    return OrcaVoiceChat.fetchRelayTtsAudio(input)
  },
  cancelFetch: (requestId) => {
    OrcaVoiceChat?.cancelTtsFetch(requestId)
  }
}

export const nativePlaybackDriver: VoiceAudioPlaybackDriver = {
  playAudioFile: (uri, deleteAfterPlay) =>
    OrcaVoiceChat
      ? OrcaVoiceChat.playAudioFile(uri, deleteAfterPlay)
      : Promise.resolve({ completed: false, error: 'native_voice_module_unavailable' }),
  stopAudio: () => {
    OrcaVoiceChat?.stopAudio()
  },
  isSystemTtsAvailable: () =>
    OrcaVoiceChat ? OrcaVoiceChat.isSystemTtsAvailable() : Promise.resolve(false),
  speakSystemTts: (options) =>
    OrcaVoiceChat
      ? OrcaVoiceChat.speakSystemTts(options)
      : Promise.resolve({ completed: false, error: 'native_voice_module_unavailable' }),
  stopSystemTts: () => {
    OrcaVoiceChat?.stopSystemTts()
  },
  cancelAllFetches: () => {
    OrcaVoiceChat?.cancelAllTtsFetches()
  },
  deleteAudioFile: (uri) => {
    OrcaVoiceChat?.deleteRecordedAudioFile(uri)
  }
}

export function createNativeEdgeTtsProvider(
  getRelayBaseUrl?: () => string | null
): RelayEdgeTtsProvider {
  const direct = new EdgeTtsProvider(nativeEdgeTtsTransport)
  return new RelayEdgeTtsProvider(
    nativeRelayEdgeTtsTransport,
    direct,
    getRelayBaseUrl ?? (() => null)
  )
}

export function createNativeSystemTtsProvider(): SystemTtsProvider {
  return new SystemTtsProvider(() => OrcaVoiceChat !== null)
}
