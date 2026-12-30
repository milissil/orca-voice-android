import type { PlaybackResult } from '../../../../modules/orca-voice-chat/src/index'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { VoiceAudioLruCache } from './voice-audio-cache'

export const VOICE_AUDIO_REMOTE_MAX_BYTES = 15 * 1024 * 1024
// Match official MAX_FILE_RANGE_READ_BYTES (256 KiB) rounded down to a multiple of 3 for padding-free base64 joins.
const ATTACHMENT_CHUNK_BYTES = Math.floor((256 * 1024) / 3) * 3

export type VoiceAudioBubblePlayerState = {
  activeKey: string | null
  status: 'idle' | 'loading' | 'playing'
  errorKey: string | null
  errorMessage: string | null
}

const INITIAL_STATE: VoiceAudioBubblePlayerState = {
  activeKey: null,
  status: 'idle',
  errorKey: null,
  errorMessage: null
}

export type VoiceAudioBubblePlaybackDriver = {
  playAudioFile(uri: string, deleteAfterPlay: boolean): Promise<PlaybackResult>
  stopAudio(): void
}

type AttachmentChunkPayload = {
  size: number
  snapshot: string
  contentBase64: string
  bytesRead: number
  eof: boolean
}

function parseAttachmentChunk(raw: unknown): AttachmentChunkPayload | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.size !== 'number' ||
    typeof obj.snapshot !== 'string' ||
    typeof obj.contentBase64 !== 'string' ||
    typeof obj.bytesRead !== 'number' ||
    typeof obj.eof !== 'boolean'
  ) {
    return null
  }
  return {
    size: obj.size,
    snapshot: obj.snapshot,
    contentBase64: obj.contentBase64,
    bytesRead: obj.bytesRead,
    eof: obj.eof
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Aborted')
    err.name = 'AbortError'
    throw err
  }
}

/**
 * Pulls raw audio bytes from the paired desktop host via Orca's existing
 * `agentSessionAttachment.readTextChunk` paged attachment RPC (zero desktop changes).
 */
export async function fetchRemoteVoiceAudioBase64(
  client: RpcClient,
  audioPath: string,
  signal?: AbortSignal
): Promise<string> {
  if (client.getState() !== 'connected') {
    throw new Error('宿主连接已断开，请重连后重试')
  }
  assertNotAborted(signal)

  const probeReply = await client.sendRequest(
    'agentSessionAttachment.readTextChunk',
    { path: audioPath, offset: 0, length: 1 },
    { timeoutMs: 15_000, failWhenDisconnected: true, signal }
  )
  assertNotAborted(signal)
  if (!probeReply.ok) {
    throw new Error(probeReply.error.message || probeReply.error.code || '无法读取远端语音附件')
  }
  const probe = parseAttachmentChunk(probeReply.result)
  if (!probe) {
    throw new Error('远端语音附件响应格式异常')
  }
  if (probe.size <= 0) {
    throw new Error('远端语音附件为空')
  }
  if (probe.size > VOICE_AUDIO_REMOTE_MAX_BYTES) {
    throw new Error('语音文件超过 15 MB 上限，无法回拉播放')
  }

  const parts: string[] = []
  let offset = 0
  while (offset < probe.size) {
    assertNotAborted(signal)
    const reply = await client.sendRequest(
      'agentSessionAttachment.readTextChunk',
      {
        path: audioPath,
        offset,
        length: ATTACHMENT_CHUNK_BYTES,
        expectedSnapshot: probe.snapshot
      },
      { timeoutMs: 15_000, failWhenDisconnected: true, signal }
    )
    assertNotAborted(signal)
    if (!reply.ok) {
      throw new Error(reply.error.message || reply.error.code || '分段拉取语音失败')
    }
    const chunk = parseAttachmentChunk(reply.result)
    if (!chunk || chunk.snapshot !== probe.snapshot || chunk.bytesRead <= 0) {
      throw new Error('语音附件读取中断或已变更')
    }
    parts.push(chunk.contentBase64)
    offset += chunk.bytesRead
    if (chunk.eof) {
      break
    }
  }
  const joined = parts.join('')
  if (!joined) {
    throw new Error('远端返回的语音内容为空')
  }
  return joined
}

function formatBubblePlaybackError(error: unknown, stage: 'fetch' | 'cache' | 'play'): string {
  const raw = error instanceof Error ? error.message : String(error)
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (stage === 'fetch') {
    return clean ? `拉取原声失败：${clean}` : '拉取原声失败'
  }
  if (stage === 'cache') {
    return clean ? `缓存原声失败：${clean}` : '缓存原声失败'
  }
  return clean ? `播放失败：${clean}` : '播放失败'
}

/**
 * Single-active inline voice bubble player:
 * checks local LRU cache first (0ms local play), falls back to host attachment RPC on miss,
 * auto-stops previous bubble when switching, and surfaces real errors directly below the bubble.
 */
export class VoiceAudioBubblePlayer {
  private readonly cache: Pick<VoiceAudioLruCache, 'get' | 'put'>
  private readonly getDriver: () => VoiceAudioBubblePlaybackDriver | null
  private readonly fetchRemote: (
    client: RpcClient,
    audioPath: string,
    signal?: AbortSignal
  ) => Promise<string>

  private state: VoiceAudioBubblePlayerState = INITIAL_STATE
  private readonly listeners = new Set<() => void>()
  private seq = 0
  private activeAbort: AbortController | null = null

  constructor(args: {
    cache: Pick<VoiceAudioLruCache, 'get' | 'put'>
    getDriver: () => VoiceAudioBubblePlaybackDriver | null
    fetchRemote?: (client: RpcClient, audioPath: string, signal?: AbortSignal) => Promise<string>
  }) {
    this.cache = args.cache
    this.getDriver = args.getDriver
    this.fetchRemote = args.fetchRemote ?? fetchRemoteVoiceAudioBase64
  }

  getSnapshot = (): VoiceAudioBubblePlayerState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: VoiceAudioBubblePlayerState): void {
    this.state = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  stop(): void {
    this.seq += 1
    this.activeAbort?.abort()
    this.activeAbort = null
    this.getDriver()?.stopAudio()
    if (this.state.status !== 'idle' || this.state.activeKey !== null) {
      this.setState({
        activeKey: null,
        status: 'idle',
        errorKey: null,
        errorMessage: null
      })
    }
  }

  async toggle(args: { key: string; audioPath: string; client: RpcClient | null }): Promise<void> {
    const { key, audioPath, client } = args
    if (
      this.state.activeKey === key &&
      (this.state.status === 'playing' || this.state.status === 'loading')
    ) {
      this.stop()
      return
    }

    const driver = this.getDriver()
    if (!driver) {
      this.setState({
        activeKey: null,
        status: 'idle',
        errorKey: key,
        errorMessage: '当前平台暂不支持原声气泡播放'
      })
      return
    }

    this.seq += 1
    const token = this.seq
    this.activeAbort?.abort()
    const controller = new AbortController()
    this.activeAbort = controller
    driver.stopAudio()

    let localUri: string
    try {
      const cached = await this.cache.get(audioPath)
      if (token !== this.seq) {
        return
      }
      if (cached) {
        logVoiceDiag('bubble.play.hit', `key=${cached.key} bytes=${cached.bytes}`)
        localUri = cached.uri
      } else {
        if (!client) {
          this.setState({
            activeKey: null,
            status: 'idle',
            errorKey: key,
            errorMessage: '未连接到电脑宿主，无法拉取历史原声'
          })
          return
        }
        this.setState({
          activeKey: key,
          status: 'loading',
          errorKey: null,
          errorMessage: null
        })
        let base64: string
        try {
          base64 = await this.fetchRemote(client, audioPath, controller.signal)
        } catch (err) {
          if (token !== this.seq || controller.signal.aborted) {
            return
          }
          const msg = formatBubblePlaybackError(err, 'fetch')
          logVoiceDiag('bubble.fetch.err', msg)
          this.setState({
            activeKey: null,
            status: 'idle',
            errorKey: key,
            errorMessage: msg
          })
          return
        }
        if (token !== this.seq) {
          return
        }
        try {
          const stored = await this.cache.put(audioPath, base64)
          logVoiceDiag('bubble.fetch.ok', `key=${stored.key} bytes=${stored.bytes}`)
          localUri = stored.uri
        } catch (err) {
          if (token !== this.seq) {
            return
          }
          const msg = formatBubblePlaybackError(err, 'cache')
          logVoiceDiag('bubble.cache.err', msg)
          this.setState({
            activeKey: null,
            status: 'idle',
            errorKey: key,
            errorMessage: msg
          })
          return
        }
      }
    } catch (err) {
      if (token !== this.seq) {
        return
      }
      const msg = formatBubblePlaybackError(err, 'cache')
      logVoiceDiag('bubble.cache.err', msg)
      this.setState({
        activeKey: null,
        status: 'idle',
        errorKey: key,
        errorMessage: msg
      })
      return
    }

    if (token !== this.seq) {
      return
    }
    this.setState({
      activeKey: key,
      status: 'playing',
      errorKey: null,
      errorMessage: null
    })

    try {
      const result = await driver.playAudioFile(localUri, false)
      if (token !== this.seq) {
        return
      }
      if (!result.completed && !result.interrupted && result.error) {
        const msg = formatBubblePlaybackError(result.error, 'play')
        logVoiceDiag('bubble.play.err', msg)
        this.setState({
          activeKey: null,
          status: 'idle',
          errorKey: key,
          errorMessage: msg
        })
        return
      }
      this.setState({
        activeKey: null,
        status: 'idle',
        errorKey: null,
        errorMessage: null
      })
    } catch (err) {
      if (token !== this.seq) {
        return
      }
      const msg = formatBubblePlaybackError(err, 'play')
      logVoiceDiag('bubble.play.err', msg)
      this.setState({
        activeKey: null,
        status: 'idle',
        errorKey: key,
        errorMessage: msg
      })
    }
  }
}
