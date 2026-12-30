import type { FetchEdgeTtsAudioResult } from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { TtsAudioAsset, TtsProvider, TtsSynthesizeRequest } from '../types'
import { buildEdgeTtsWebSocketRequest, parseClockSkewSeconds } from './edge-tts-protocol'

export type EdgeTtsTransport = {
  fetchAudio(input: {
    requestId: string
    url: string
    headers: Record<string, string>
    configMessage: string
    ssmlMessage: string
    timeoutMs: number
  }): Promise<FetchEdgeTtsAudioResult>
  cancelFetch(requestId: string): void
}

export class EdgeTtsProvider implements TtsProvider {
  readonly id = 'edge'
  readonly displayName = 'Edge 拟真语音'
  readonly requiresNetwork = true

  private clockSkewSeconds = 0

  constructor(private readonly transport: EdgeTtsTransport) {}

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsAudioAsset> {
    const attempt = async (skewSec: number): Promise<FetchEdgeTtsAudioResult> => {
      // Do not pass non-UUID queue IDs (e.g. `tts-0-1`) as wire X-RequestId; protocol generates 32-hex UUID.
      const built = buildEdgeTtsWebSocketRequest({
        text: request.text,
        voice: request.voice,
        rate: request.rate,
        pitch: request.pitch,
        clockSkewSeconds: skewSec
      })
      return this.transport.fetchAudio({
        requestId: request.requestId,
        url: built.url,
        headers: built.headers,
        configMessage: built.configMessage,
        ssmlMessage: built.ssmlMessage,
        timeoutMs: request.timeoutMs ?? 15_000
      })
    }

    let result = await attempt(this.clockSkewSeconds)
    if (!result.ok && result.statusCode === 403 && !result.cancelled) {
      const computedSkew = parseClockSkewSeconds(result.serverDate)
      if (computedSkew !== null && Math.abs(computedSkew - this.clockSkewSeconds) > 5) {
        logVoiceDiag('tts.edge.retry403', `skew=${Math.round(computedSkew)}s`)
        this.clockSkewSeconds = computedSkew
        result = await attempt(this.clockSkewSeconds)
      }
    }

    if (!result.ok) {
      const reason = result.cancelled
        ? 'cancelled'
        : result.statusCode > 0
          ? `status=${result.statusCode} ${result.error}`
          : result.error
      logVoiceDiag('tts.edge.err', reason)
      throw new Error(reason)
    }

    logVoiceDiag(
      'tts.edge.ok',
      `bytes=${result.bytes} chunks=${result.chunks} voice=${request.voice}`
    )
    return {
      kind: 'file',
      uri: result.uri,
      providerId: this.id,
      bytes: result.bytes,
      deleteAfterPlay: true
    }
  }

  cancel(requestId: string): void {
    this.transport.cancelFetch(requestId)
  }
}
