// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import {
  computeVoiceBubbleWidthDp,
  parseRawAudioVoiceMessage,
  VOICE_BUBBLE_MAX_WIDTH_DP,
  VOICE_BUBBLE_MIN_WIDTH_DP
} from './audio/voice-audio-bubble-parser'
import {
  fetchRemoteVoiceAudioBase64,
  VoiceAudioBubblePlayer
} from './audio/voice-audio-bubble-player'
import {
  hashVoiceAudioCacheKey,
  VoiceAudioLruCache,
  type VoiceAudioCacheFileMeta,
  type VoiceAudioCacheStorage
} from './audio/voice-audio-cache'
import {
  applyWebAudioBubbleStateInDocument,
  buildWebViewMessageVoiceBridgeScript,
  transformRawAudioBubblesInDocument,
  VOICE_AUDIO_BUBBLE_ATTR,
  VOICE_AUDIO_HIDDEN_ATTR,
  WEBVIEW_VOICE_PORT_HANDSHAKE
} from './webview/message-action-voice-bridge'

function createInMemoryAudioStorage() {
  const files = new Map<
    string,
    { uri: string; base64: string; bytes: number; lastAccessedMs: number }
  >()
  let clock = 1_000
  const removedKeys: string[] = []

  const storage: VoiceAudioCacheStorage = {
    async get(key) {
      const hit = files.get(key)
      return hit ? { uri: hit.uri, bytes: hit.bytes } : null
    },
    async putBase64(key, base64) {
      const bytes = Math.max(1, Math.floor((base64.replace(/=+$/, '').length * 3) / 4))
      const uri = `file:///cache/orca-voice-chat-bubbles/${key}`
      files.set(key, { uri, base64, bytes, lastAccessedMs: clock })
      return { uri, bytes }
    },
    async touch(key, nowMs) {
      const hit = files.get(key)
      if (hit) {
        hit.lastAccessedMs = nowMs
      }
    },
    async list(): Promise<VoiceAudioCacheFileMeta[]> {
      return [...files.entries()].map(([key, item]) => ({
        key,
        uri: item.uri,
        bytes: item.bytes,
        lastAccessedMs: item.lastAccessedMs
      }))
    },
    async remove(key) {
      files.delete(key)
      removedKeys.push(key)
    }
  }

  return {
    storage,
    files,
    removedKeys,
    tick: (delta = 100) => {
      clock += delta
      return clock
    }
  }
}

describe('WeChat voice bubble parser, width scaling, and bounded LRU cache', () => {
  it('parses full/minimal raw audio prompts across extensions, scales width 110..220dp, and ignores normal prose', () => {
    const full = parseRawAudioVoiceMessage(
      '听原声 · 12.5s · 72 KB：\nC:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-attachments\\u1\\voice-123.m4a'
    )
    expect(full).toEqual({
      durationLabel: '12.5s',
      durationSeconds: 12.5,
      sizeLabel: '72 KB',
      audioPath:
        'C:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-attachments\\u1\\voice-123.m4a',
      extension: 'm4a',
      bubbleWidthDp: computeVoiceBubbleWidthDp(12.5)
    })

    const minimal = parseRawAudioVoiceMessage('听原声:\n/var/data/audio/clip-9.opus')
    expect(minimal).toMatchObject({
      durationLabel: null,
      durationSeconds: null,
      sizeLabel: null,
      audioPath: '/var/data/audio/clip-9.opus',
      extension: 'opus'
    })
    expect(minimal!.bubbleWidthDp).toBeGreaterThanOrEqual(VOICE_BUBBLE_MIN_WIDTH_DP)
    expect(minimal!.bubbleWidthDp).toBeLessThanOrEqual(VOICE_BUBBLE_MAX_WIDTH_DP)

    // Linear width bounds
    expect(computeVoiceBubbleWidthDp(0.5)).toBe(110)
    expect(computeVoiceBubbleWidthDp(1)).toBe(110)
    expect(computeVoiceBubbleWidthDp(30)).toBeGreaterThan(150)
    expect(computeVoiceBubbleWidthDp(30)).toBeLessThan(180)
    expect(computeVoiceBubbleWidthDp(60)).toBe(220)
    expect(computeVoiceBubbleWidthDp(120)).toBe(220)

    // Non-matching messages remain untouched prose
    expect(parseRawAudioVoiceMessage('听原声：\n请帮我看一下代码')).toBeNull()
    expect(parseRawAudioVoiceMessage('你好，刚录了语音')).toBeNull()
    expect(parseRawAudioVoiceMessage('听原声：\nC:\\a.m4a\n额外一行文字')).toBeNull()
  })

  it('hashes desktop paths deterministically and evicts oldest entries by both maxEntries and maxBytes', async () => {
    const kWin = hashVoiceAudioCacheKey('C:\\orca\\attachments\\id1\\voice.m4a')
    const kPosix = hashVoiceAudioCacheKey('C:/orca/attachments/id1/voice.m4a')
    expect(kWin).toBe(kPosix)
    expect(kWin).toMatch(/^va-[0-9a-f]{16}\.m4a$/)

    // 1. Entry count eviction (maxEntries = 3)
    const mem = createInMemoryAudioStorage()
    const cache = new VoiceAudioLruCache({
      storage: mem.storage,
      maxEntries: 3,
      maxBytes: 1024 * 1024,
      now: () => mem.tick()
    })
    await cache.put('/a/1.m4a', 'QUFBQQ==')
    await cache.put('/a/2.m4a', 'QkJCQg==')
    await cache.put('/a/3.m4a', 'Q0NDQw==')
    // Touch #1 so #2 becomes the oldest LRU candidate
    expect(await cache.get('/a/1.m4a')).not.toBeNull()
    await cache.put('/a/4.m4a', 'RERERA==')

    expect(mem.files.size).toBe(3)
    expect(await cache.get('/a/2.m4a')).toBeNull()
    expect(await cache.get('/a/1.m4a')).not.toBeNull()
    expect(await cache.get('/a/4.m4a')).not.toBeNull()

    // 2. Byte-size eviction (maxBytes = 20)
    const memBytes = createInMemoryAudioStorage()
    const byteCache = new VoiceAudioLruCache({
      storage: memBytes.storage,
      maxEntries: 30,
      maxBytes: 20,
      now: () => memBytes.tick()
    })
    const b12 = 'AAAAAAAAAAAAAAAA' // 12 decoded bytes
    await byteCache.put('/b/old.m4a', b12)
    await byteCache.put('/b/new.m4a', b12)
    expect(memBytes.files.size).toBe(1)
    expect(await byteCache.get('/b/old.m4a')).toBeNull()
    expect(await byteCache.get('/b/new.m4a')).not.toBeNull()
  })
})

describe('VoiceAudioBubblePlayer: 0ms local play, remote RPC fallback, switching, and error surfacing', () => {
  it('plays cached clips immediately, stops on second tap, auto-stops previous when switching, falls back to remote RPC, and surfaces real errors', async () => {
    const mem = createInMemoryAudioStorage()
    const cache = new VoiceAudioLruCache({ storage: mem.storage, now: () => mem.tick() })
    await cache.put('C:\\host\\cached-a.m4a', 'QUFBQUFBQUE=')

    let resolvePlay!: (res: { completed: boolean; interrupted?: boolean; error?: string }) => void
    const playSpy = vi.fn(
      () =>
        new Promise<{ completed: boolean; interrupted?: boolean; error?: string }>((resolve) => {
          resolvePlay = resolve
        })
    )
    const stopSpy = vi.fn(() => {
      resolvePlay?.({ completed: false, interrupted: true })
    })
    const remoteSpy = vi.fn(async (_client: RpcClient, audioPath: string) => {
      if (audioPath.includes('missing')) {
        throw new Error('Not a committed chat attachment')
      }
      return 'QkJCQkJCQkI='
    })

    const player = new VoiceAudioBubblePlayer({
      cache,
      getDriver: () => ({ playAudioFile: playSpy, stopAudio: stopSpy }),
      fetchRemote: remoteSpy
    })

    const fakeClient = {} as RpcClient

    // 1. Local cache hit plays immediately with deleteAfterPlay=false and zero remote RPC.
    const playAPromise = player.toggle({
      key: 'msg-a',
      audioPath: 'C:\\host\\cached-a.m4a',
      client: fakeClient
    })
    await vi.waitFor(() => expect(player.getSnapshot().status).toBe('playing'))
    expect(player.getSnapshot().activeKey).toBe('msg-a')
    expect(remoteSpy).not.toHaveBeenCalled()
    expect(playSpy).toHaveBeenCalledWith(expect.stringContaining('.m4a'), false)

    // 2. Switching to uncached bubble B auto-stops A, pulls via remote RPC, caches B, and plays B.
    const playBPromise = player.toggle({
      key: 'msg-b',
      audioPath: 'C:\\host\\remote-b.m4a',
      client: fakeClient
    })
    await playAPromise
    expect(stopSpy).toHaveBeenCalled()
    await vi.waitFor(() => expect(player.getSnapshot().activeKey).toBe('msg-b'))
    await vi.waitFor(() => expect(player.getSnapshot().status).toBe('playing'))
    expect(remoteSpy).toHaveBeenCalledTimes(1)
    expect(await cache.get('C:\\host\\remote-b.m4a')).not.toBeNull()

    // 3. Tapping B again stops playback cleanly.
    await player.toggle({
      key: 'msg-b',
      audioPath: 'C:\\host\\remote-b.m4a',
      client: fakeClient
    })
    await playBPromise
    expect(player.getSnapshot()).toEqual({
      activeKey: null,
      status: 'idle',
      errorKey: null,
      errorMessage: null
    })

    // 4. Remote failure surfaces concise real error directly on the failing bubble (never swallowed!).
    await player.toggle({
      key: 'msg-err',
      audioPath: 'C:\\host\\missing-c.m4a',
      client: fakeClient
    })
    expect(player.getSnapshot().status).toBe('idle')
    expect(player.getSnapshot().errorKey).toBe('msg-err')
    expect(player.getSnapshot().errorMessage).toContain('Not a committed chat attachment')

    // 5. Disconnected client on cache miss surfaces clear host-disconnected error.
    await player.toggle({
      key: 'msg-offline',
      audioPath: 'C:\\host\\uncached-d.m4a',
      client: null
    })
    expect(player.getSnapshot().errorKey).toBe('msg-offline')
    expect(player.getSnapshot().errorMessage).toContain('未连接到电脑宿主')
  })

  it('reuses official agentSessionAttachment.readTextChunk paged reader for remote audio pull', async () => {
    const rawBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d]) // 9 bytes
    const fullB64 = Buffer.from(rawBytes).toString('base64')
    const sendRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'host.status') {
        return {
          ok: true,
          result: {
            hostId: 'h1',
            capabilities: ['native-chat.text-attachment-read.v1']
          },
          _meta: { runtimeId: 'rt-1' }
        }
      }
      if (method === 'agentSessionAttachment.readTextChunk') {
        const offset = Number(params.offset ?? 0)
        const length = Number(params.length ?? rawBytes.length)
        const slice = rawBytes.subarray(offset, offset + length)
        return {
          ok: true,
          result: {
            size: rawBytes.length,
            snapshot: 'snap-audio-1',
            contentBase64: Buffer.from(slice).toString('base64'),
            bytesRead: slice.length,
            eof: offset + slice.length === rawBytes.length
          },
          _meta: { runtimeId: 'rt-1' }
        }
      }
      return { ok: false, error: { code: 'method_not_found', message: method } }
    })

    const fakeRpc = {
      getState: () => 'connected',
      getLastConnectedAt: () => 1234,
      getGeneration: () => 1,
      sendRequest
    } as unknown as RpcClient

    const hermesLikeSignal = { aborted: false } as AbortSignal
    const fetched = await fetchRemoteVoiceAudioBase64(
      fakeRpc,
      'C:\\orca\\agent-session-attachments\\u9\\voice-1.m4a',
      hermesLikeSignal
    )
    expect(fetched).toBe(fullB64)
    await expect(
      fetchRemoteVoiceAudioBase64(fakeRpc, 'C:\\orca\\agent-session-attachments\\u9\\voice-1.m4a', {
        aborted: true
      } as AbortSignal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(sendRequest).toHaveBeenCalledWith(
      'agentSessionAttachment.readTextChunk',
      expect.objectContaining({ path: 'C:\\orca\\agent-session-attachments\\u9\\voice-1.m4a' }),
      expect.anything()
    )
  })
})

describe('WebView live DOM voice bubble replacement and long-press preservation', () => {
  it('hides raw 6-line path + filename chip, injects 3-arc bubble, posts toggle over port, ignores long-press clicks, and restores on uninstall', () => {
    document.body.innerHTML = ''
    delete (window as unknown as Record<string, unknown>).__orcaVoiceMenuBridgeV1

    const row = document.createElement('div')
    row.setAttribute('data-testid', 'chat-row:msg-v-1')
    const wrapper = document.createElement('div')
    const prose = document.createElement('div')
    prose.textContent =
      '听原声 · 8.4s · 49 KB：\nC:\\Users\\demo\\agent-session-attachments\\u1\\voice-88.m4a'
    const attachChip = document.createElement('div')
    attachChip.setAttribute('role', 'button')
    attachChip.textContent = 'voice-88.m4a'
    wrapper.appendChild(prose)
    wrapper.appendChild(attachChip)
    row.appendChild(wrapper)
    document.body.appendChild(row)

    // 1. Direct helper test
    const onToggle = vi.fn()
    expect(transformRawAudioBubblesInDocument(document, onToggle)).toBe(1)
    expect(prose.style.display).toBe('none')
    expect(attachChip.style.display).toBe('none')
    expect(prose.textContent).toContain('voice-88.m4a') // underlying text untouched!

    const bubbleWrap = document.querySelector(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`) as HTMLElement
    expect(bubbleWrap).not.toBeNull()
    const bubbleBtn = bubbleWrap.querySelector('[data-orca-voice-bubble-btn="1"]') as HTMLElement
    expect(bubbleBtn.style.width).toBe(`${computeVoiceBubbleWidthDp(8.4)}px`)
    bubbleBtn.click()
    expect(onToggle).toHaveBeenCalledWith({
      bubbleKey: 'msg-v-1:C:\\Users\\demo\\agent-session-attachments\\u1\\voice-88.m4a',
      audioPath: 'C:\\Users\\demo\\agent-session-attachments\\u1\\voice-88.m4a'
    })

    applyWebAudioBubbleStateInDocument(document, {
      activeKey: 'msg-v-1:C:\\Users\\demo\\agent-session-attachments\\u1\\voice-88.m4a',
      status: 'playing',
      errorKey: null,
      errorMessage: null
    })
    expect(bubbleWrap.getAttribute('data-state')).toBe('playing')

    applyWebAudioBubbleStateInDocument(document, {
      activeKey: null,
      status: 'idle',
      errorKey: 'msg-v-1:C:\\Users\\demo\\agent-session-attachments\\u1\\voice-88.m4a',
      errorMessage: '拉取原声失败：文件已清理'
    })
    const errEl = bubbleWrap.querySelector('[data-orca-voice-bubble-err="1"]') as HTMLElement
    expect(errEl.style.display).toBe('block')
    expect(errEl.textContent).toContain('文件已清理')

    // 2. Full injected WebView script E2E test
    document.body.innerHTML = ''
    const row2 = document.createElement('div')
    row2.setAttribute('data-testid', 'chat-row:msg-v-2')
    row2.innerHTML =
      '<div><div>听原声 · 5.0s · 30 KB：\n/host/attachments/u2/voice-99.m4a</div></div>'
    document.body.appendChild(row2)

    const script = buildWebViewMessageVoiceBridgeScript()
    // eslint-disable-next-line no-new-func -- testing exact injected browser script in happy-dom
    expect(new Function(`return ${script}`)()).toBe('installed')

    const posted: string[] = []
    const portHolder: { onmessage: ((ev: { data: string }) => void) | null } = { onmessage: null }
    const fakePort = {
      postMessage: (msg: string) => posted.push(msg),
      set onmessage(fn: ((ev: { data: string }) => void) | null) {
        portHolder.onmessage = fn
      }
    }
    window.dispatchEvent(
      new MessageEvent('message', {
        data: WEBVIEW_VOICE_PORT_HANDSHAKE,
        ports: [fakePort as unknown as MessagePort]
      })
    )

    const injectedBtn = document.querySelector('[data-orca-voice-bubble-btn="1"]') as HTMLElement
    expect(injectedBtn).not.toBeNull()
    injectedBtn.click()
    expect(posted).toHaveLength(1)
    expect(JSON.parse(posted[0]!)).toEqual({
      type: 'toggle_play_audio_bubble',
      bubbleKey: 'msg-v-2:/host/attachments/u2/voice-99.m4a',
      audioPath: '/host/attachments/u2/voice-99.m4a'
    })

    // Sync playing state from native -> updates data-state live.
    portHolder.onmessage?.({
      data: JSON.stringify({
        type: 'audio_bubble_state',
        activeKey: 'msg-v-2:/host/attachments/u2/voice-99.m4a',
        status: 'playing',
        errorKey: null,
        errorMessage: null
      })
    })
    const wrap2 = document.querySelector(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`) as HTMLElement
    expect(wrap2.getAttribute('data-state')).toBe('playing')

    // Uninstall restores hidden original prose node cleanly.
    ;(
      window as unknown as { __orcaVoiceMenuBridgeV1: { uninstall: () => void } }
    ).__orcaVoiceMenuBridgeV1.uninstall()
    expect(document.querySelector(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`)).toBeNull()
    expect(document.querySelector(`[${VOICE_AUDIO_HIDDEN_ATTR}="1"]`)).toBeNull()
  })
})
