import { AppState, Platform } from 'react-native'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import {
  PAIRING_GET_DIRECT_ENDPOINTS_METHOD,
  PairingGetDirectEndpointsResultSchema
} from '../../../../src/shared/remote-runtime/pairing/pairing-direct-endpoints-contract'
import { OrcaVoiceChat } from '../../../modules/orca-voice-chat/src/index'
import {
  loadHostCatalog,
  loadHosts,
  peekHostCatalog,
  peekHosts
} from '../../host-catalog/host-store'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { logVoiceDiag } from './diagnostics/voice-chat-diagnostics'
import type { BackgroundRpcKeepaliveController } from './session/voice-chat-background-keepalive'
import { DEFAULT_VOICE_CHAT_SETTINGS, voiceLocaleForSettings } from './settings'
import {
  createNativeEdgeTtsProvider,
  createNativeSystemTtsProvider,
  nativePlaybackDriver
} from './tts/native-tts-drivers'
import {
  deriveEdgeTtsRelayUrlFromEndpointList,
  deriveEdgeTtsRelayUrlFromHostEndpoint,
  resolveEffectiveEdgeTtsRelayUrl
} from './tts/relay-edge-tts-provider'
import { TtsPlaybackQueue } from './tts/tts-playback-queue'
import { TtsProviderRegistry } from './tts/tts-provider'
import { VoiceChatEngine } from './voice-chat-engine'

const KEEP_AWAKE_TAG = 'orca-voice-chat'

export function createVoiceChatEngine(
  relayHolder: { autoRelayUrl: string | null },
  keepalive: BackgroundRpcKeepaliveController
): VoiceChatEngine {
  const registry = new TtsProviderRegistry()
  let createdEngine: VoiceChatEngine | null = null

  registry.register(
    createNativeEdgeTtsProvider(() => {
      const configured = createdEngine?.getSettings().ttsRelayUrl
      return resolveEffectiveEdgeTtsRelayUrl(configured, relayHolder.autoRelayUrl)
    })
  )
  registry.register(createNativeSystemTtsProvider())

  const playbackQueue = new TtsPlaybackQueue(
    () => {
      const cur = createdEngine?.getSettings() ?? DEFAULT_VOICE_CHAT_SETTINGS
      const activeVoice = createdEngine?.getActiveTtsVoice() ?? cur.edgeVoice
      const edge = registry.get('edge')!
      const sys = registry.get('system')!
      const primary = cur.providerId === 'system' ? sys : edge
      const fallback = cur.providerId === 'edge' && cur.autoFallbackToSystemTts ? sys : null
      return {
        primaryProvider: primary,
        fallbackProvider: fallback,
        voice: activeVoice,
        locale: voiceLocaleForSettings({ ...cur, edgeVoice: activeVoice }),
        rate: cur.speechRate,
        autoFallback: cur.autoFallbackToSystemTts
      }
    },
    {
      onSpeakingSentence: (sentence, providerId, usedFallback) => {
        createdEngine?.handleSpeakingSentence(sentence, providerId, usedFallback)
      },
      onFallback: (reason) => {
        createdEngine?.handleTtsFallback(reason)
      },
      onIdle: () => {
        createdEngine?.handlePlaybackIdle()
      },
      onError: (msg) => {
        createdEngine?.handlePlaybackError(msg)
      }
    },
    nativePlaybackDriver
  )

  createdEngine = new VoiceChatEngine({
    isPlatformSupported: () => Platform.OS === 'android',
    getNativeDriver: () => OrcaVoiceChat,
    getAppState: () => AppState.currentState ?? 'active',
    playbackQueue,
    onKeepAwakeChange: (active) => {
      if (active) {
        void activateKeepAwakeAsync(KEEP_AWAKE_TAG)
      } else {
        void deactivateKeepAwake(KEEP_AWAKE_TAG)
      }
    },
    onBackgroundCallActiveChange: (active) => {
      keepalive.setActive(active)
    }
  })

  return createdEngine
}

export function peekAutoRelayUrl(hostId: string): string | null {
  const host = peekHosts()?.find((item) => item.id === hostId)
  const fromProfile = deriveEdgeTtsRelayUrlFromHostEndpoint(host?.endpoint)
  if (fromProfile) {
    return fromProfile
  }
  const catalogEntry = peekHostCatalog()?.find((item) => item.id === hostId)
  return deriveEdgeTtsRelayUrlFromHostEndpoint(catalogEntry?.endpoint)
}

export async function loadAutoRelayUrlFromStores(hostId: string): Promise<string | null> {
  const [hosts, catalog] = await Promise.all([
    loadHosts().catch((err: unknown) => {
      logVoiceDiag(
        'relay.derive.err',
        `loadHosts:${err instanceof Error ? err.message : String(err)}`
      )
      return []
    }),
    loadHostCatalog().catch((err: unknown) => {
      logVoiceDiag(
        'relay.derive.err',
        `loadCatalog:${err instanceof Error ? err.message : String(err)}`
      )
      return []
    })
  ])
  return deriveEdgeTtsRelayUrlFromEndpointList([
    hosts.find((item) => item.id === hostId)?.endpoint,
    catalog.find((item) => item.id === hostId)?.endpoint
  ])
}

/**
 * Always queries live desktop `pairing.getDirectEndpoints` FIRST when connected so DHCP Wi-Fi IP
 * changes or cloud-relay stored endpoints never mask the desktop's current private LAN IPv4.
 */
export async function resolveAutoRelayUrlViaRpc(
  hostId: string,
  rpcClient: RpcClient
): Promise<string | null> {
  const res = await rpcClient
    .sendRequest(PAIRING_GET_DIRECT_ENDPOINTS_METHOD, {}, { timeoutMs: 4_000 })
    .catch((err: unknown) => {
      logVoiceDiag('relay.derive.err', `rpc:${err instanceof Error ? err.message : String(err)}`)
      return null
    })
  if (res && res.ok) {
    const parsed = PairingGetDirectEndpointsResultSchema.safeParse(res.result)
    if (parsed.success) {
      const fromRpc = deriveEdgeTtsRelayUrlFromEndpointList(parsed.data.endpoints)
      if (fromRpc) {
        return fromRpc
      }
    }
  }
  return loadAutoRelayUrlFromStores(hostId)
}
