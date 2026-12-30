import type { FetchEdgeTtsAudioResult } from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { TtsAudioAsset, TtsProvider, TtsSynthesizeRequest } from '../types'

export const DEFAULT_EDGE_TTS_RELAY_PORT = 1235
export const EDGE_TTS_RELAY_DISABLED_SENTINEL = 'off'

export type RelayEdgeTtsTransport = {
  fetchRelayAudio(input: {
    requestId: string
    url: string
    jsonBody: string
    timeoutMs: number
  }): Promise<FetchEdgeTtsAudioResult>
  cancelFetch(requestId: string): void
}

export function isPrivateLanIpv4Host(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) {
    return false
  }
  const a = Number(m[1])
  const b = Number(m[2])
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function isLikelyPublicRelayDomain(host: string): boolean {
  if (isPrivateLanIpv4Host(host) || host.endsWith('.local') || host.endsWith('.lan')) {
    return false
  }
  return /(?:^|\.)relay\./i.test(host) || /\borca\.(?:app|dev|ai|sh)\b/i.test(host)
}

/** Extracts a LAN host from a paired Orca endpoint (`ws://192.168.1.100:39123`, `192.168.1.100:39123`, etc.). */
export function deriveEdgeTtsRelayUrlFromHostEndpoint(
  endpoint: string | null | undefined,
  port: number = DEFAULT_EDGE_TTS_RELAY_PORT
): string | null {
  const raw = endpoint?.trim()
  if (!raw) {
    return null
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const parsed = new URL(withScheme)
    const host = parsed.hostname.trim().toLowerCase()
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('[fe80:') ||
      isLikelyPublicRelayDomain(host)
    ) {
      return null
    }
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    return `http://${formattedHost}:${port}`
  } catch {
    return null
  }
}

/** Picks the best LAN relay URL from a desktop's advertised direct endpoints (private IPv4 preferred). */
export function deriveEdgeTtsRelayUrlFromEndpointList(
  endpoints: readonly (string | null | undefined)[],
  port: number = DEFAULT_EDGE_TTS_RELAY_PORT
): string | null {
  let fallback: string | null = null
  for (const ep of endpoints) {
    const derived = deriveEdgeTtsRelayUrlFromHostEndpoint(ep, port)
    if (!derived) {
      continue
    }
    try {
      const host = new URL(derived).hostname.toLowerCase()
      if (isPrivateLanIpv4Host(host)) {
        return derived
      }
    } catch {
      // ignore
    }
    fallback ??= derived
  }
  return fallback
}

export function isEdgeTtsRelayExplicitlyDisabled(
  configuredUrl: string | null | undefined
): boolean {
  const lower = (configuredUrl?.trim() ?? '').toLowerCase()
  return lower === 'off' || lower === 'none' || lower === 'disabled'
}

export function resolveEffectiveEdgeTtsRelayUrl(
  configuredUrl: string | null | undefined,
  autoRelayUrl: string | null | undefined
): string | null {
  const trimmed = configuredUrl?.trim() ?? ''
  if (trimmed.length > 0) {
    if (isEdgeTtsRelayExplicitlyDisabled(trimmed)) {
      return null
    }
    const bareIpv6 =
      !/^https?:\/\//i.test(trimmed) &&
      !trimmed.startsWith('[') &&
      (trimmed.match(/:/g)?.length ?? 0) >= 2
    const normalizedInput = bareIpv6
      ? `http://[${trimmed}]`
      : /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `http://${trimmed}`
    try {
      const parsed = new URL(normalizedInput)
      const explicitPort = parsed.port || String(DEFAULT_EDGE_TTS_RELAY_PORT)
      const hostPart =
        parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
          ? `[${parsed.hostname}]`
          : parsed.hostname
      let pathname = parsed.pathname.replace(/\/+$/, '')
      if (pathname === '/health') {
        pathname = ''
      }
      return `${parsed.protocol}//${hostPart}:${explicitPort}${pathname}`
    } catch {
      return normalizedInput.replace(/\/health\/?$/i, '').replace(/\/+$/, '')
    }
  }
  return autoRelayUrl ? autoRelayUrl.replace(/\/+$/, '') : null
}

export type RelayHealthStatus = {
  state: 'checking' | 'online' | 'offline' | 'unconfigured_auto' | 'disabled'
  hostLabel: string | null
  detail?: string
}

export function resolveMissingRelayHealthStatus(
  configuredUrl: string | null | undefined
): RelayHealthStatus {
  if (isEdgeTtsRelayExplicitlyDisabled(configuredUrl)) {
    return { state: 'disabled', hostLabel: null }
  }
  return { state: 'unconfigured_auto', hostLabel: null }
}

export function deriveRelayHealthUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '')
  return clean.endsWith('/tts') ? `${clean.slice(0, -4)}/health` : `${clean}/health`
}

/** Probes `<relay>/health` with a short timeout so Settings can show a live green/red plugin status dot. */
export async function probeEdgeTtsRelayHealth(
  baseUrl: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2_500
): Promise<RelayHealthStatus> {
  if (!baseUrl || !baseUrl.trim()) {
    return { state: 'unconfigured_auto', hostLabel: null }
  }
  const hostLabel = shortRelayLabel(baseUrl)
  const url = deriveRelayHealthUrl(baseUrl)
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      ...(controller ? { signal: controller.signal } : {})
    })
    if (!res.ok) {
      return { state: 'offline', hostLabel, detail: `HTTP ${res.status}` }
    }
    try {
      const data: unknown = await res.json()
      if (data && typeof data === 'object' && 'ok' in data && data.ok === false) {
        return { state: 'offline', hostLabel, detail: '插件返回未就绪' }
      }
    } catch {
      // Plain 200 OK without JSON body still counts as reachable.
    }
    return { state: 'online', hostLabel }
  } catch (error) {
    const msg =
      error instanceof Error
        ? error.name === 'AbortError'
          ? '连接超时'
          : error.message
        : String(error)
    return { state: 'offline', hostLabel, detail: msg.slice(0, 64) }
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

function shortRelayLabel(baseUrl: string): string {
  try {
    const u = new URL(baseUrl)
    return u.host || baseUrl
  } catch {
    return baseUrl
  }
}

/**
 * Primary Edge-TTS provider that tries the paired desktop LAN relay (`http://<host>:1235/tts`) first
 * so unproxied Android phones can synthesize Edge neural voices reliably, then transparently falls
 * back to direct Edge-TTS WebSocket when the relay is disabled or unreachable.
 */
export class RelayEdgeTtsProvider implements TtsProvider {
  readonly id = 'edge'
  readonly displayName = 'Edge 拟真语音 (中转优先)'
  readonly requiresNetwork = true

  constructor(
    private readonly relayTransport: RelayEdgeTtsTransport,
    private readonly directProvider: TtsProvider,
    private readonly getRelayBaseUrl: () => string | null
  ) {}

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsAudioAsset> {
    const relayBaseUrl = this.getRelayBaseUrl()
    let relayError: string | null = null

    if (relayBaseUrl) {
      const endpoint = relayBaseUrl.endsWith('/tts') ? relayBaseUrl : `${relayBaseUrl}/tts`
      const label = shortRelayLabel(relayBaseUrl)
      const jsonBody = JSON.stringify({
        text: request.text,
        voice: request.voice,
        rate: request.rate,
        ...(request.pitch ? { pitch: request.pitch } : {})
      })
      const relayResult = await this.relayTransport.fetchRelayAudio({
        requestId: request.requestId,
        url: endpoint,
        jsonBody,
        timeoutMs: Math.min(request.timeoutMs ?? 8_000, 9_000)
      })
      if (relayResult.ok) {
        logVoiceDiag(
          'tts.relay.ok',
          `host=${label} bytes=${relayResult.bytes} voice=${request.voice}`
        )
        return {
          kind: 'file',
          uri: relayResult.uri,
          providerId: 'edge-relay',
          bytes: relayResult.bytes,
          deleteAfterPlay: true
        }
      }
      if (relayResult.cancelled) {
        throw new Error('cancelled')
      }
      relayError =
        relayResult.statusCode > 0
          ? `[中转 ${label}] status=${relayResult.statusCode} ${relayResult.error}`
          : `[中转 ${label}] ${relayResult.error}`
      logVoiceDiag('tts.relay.err', relayError)
    }

    try {
      // Short direct fallback timeout when LAN relay already failed so unproxied phones do not stall 14s.
      const directRequest = relayError
        ? { ...request, timeoutMs: Math.min(request.timeoutMs ?? 14_000, 3_500) }
        : request
      return await this.directProvider.synthesize(directRequest)
    } catch (directErr) {
      const directMsg = directErr instanceof Error ? directErr.message : String(directErr)
      if (directMsg === 'cancelled') {
        throw directErr
      }
      if (relayError) {
        throw new Error(`${relayError}; [直连] ${directMsg}`)
      }
      throw new Error(`[直连] ${directMsg}`)
    }
  }

  cancel(requestId: string): void {
    this.relayTransport.cancelFetch(requestId)
    this.directProvider.cancel?.(requestId)
  }
}
