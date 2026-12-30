import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionSubscribeEvent } from '../../../../src/shared/agent-session/agent-session-wire'
import type { AgentJournalRenderItem } from '../../../../src/shared/agent-session/journal/agent-session-journal-types'
import type { AgentStatusEntry } from '../../../../src/shared/agent-status/contracts/agent-status-types'
import type { NativeChatTranscriptFrame } from '../../../../src/shared/native-chat/transcript/streaming/native-chat-transcript-frames'
import type {
  RuntimeMobileSessionAgentTab,
  RuntimeMobileSessionTerminalClientTab
} from '../../../../src/shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import {
  extractSessionTargetsFromTabsPayload,
  pickVoiceChatTarget,
  resolveAudioFilePathFromUri,
  resolveVoiceChatRpcClient
} from './session/session-target-selector'
import { REPLY_SETTLE_TIMEOUT_MS, StructuredReplyTracker } from './session/structured-reply-tracker'
import {
  buildEdgeTtsWebSocketRequest,
  escapeEdgeSsmlText,
  formatEdgeProsodyRate,
  generateSecMsGecV2,
  parseClockSkewSeconds,
  parseEdgeBinaryAudioFrame
} from './tts/edge-tts-protocol'
import { EdgeTtsProvider } from './tts/edge-tts-provider'
import { cleanMarkdownForSpeech, StreamingSentenceSplitter } from './tts/speech-text-cleaner'
import { TtsPlaybackQueue, type VoiceAudioPlaybackDriver } from './tts/tts-playback-queue'
import type { TtsAudioAsset, TtsProvider } from './types'

function makeAssistantItem(overrides: {
  itemId: string
  sequence: number
  observedAt: number
  text: string
  state?: 'running' | 'completed'
  agentId?: string
}): AgentJournalRenderItem {
  return {
    itemId: overrides.itemId,
    revision: 1,
    sequence: overrides.sequence,
    observedAt: overrides.observedAt,
    ...(overrides.agentId !== undefined ? { agentId: overrides.agentId } : {}),
    body: {
      kind: 'message',
      role: 'assistant',
      ...(overrides.state !== undefined ? { state: overrides.state } : {}),
      blocks: [{ type: 'text', text: overrides.text }]
    }
  }
}

describe('edge-tts-protocol', () => {
  it('generates v2 Sec-MS-GEC tokens in <16hex>-<64hex> format quantized to 5-minute windows', () => {
    const t0 = generateSecMsGecV2(1798558800)
    const t1 = generateSecMsGecV2(1798559099)
    const t2 = generateSecMsGecV2(1798559100)

    expect(t0).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/)
    expect(t1).toBe(t0)
    expect(t2).not.toBe(t0)
  })

  it('builds WebSocket request with Sec-MS-GEC-Version 2, MUID cookie, and escaped SSML', () => {
    const req = buildEdgeTtsWebSocketRequest({
      text: 'A < B & "C"',
      voice: 'zh-CN-XiaoyiNeural',
      rate: 1.15,
      nowMs: 1798558800_000,
      connectionId: '11112222333344445555666677778888',
      requestId: 'aaaabbbbccccddddeeeeffff00001111',
      muid: 'ABCDEF0123456789ABCDEF0123456789'
    })

    expect(req.url).toContain('Sec-MS-GEC-Version=2-143.0.3650.75')
    expect(req.url).toContain('ConnectionId=11112222333344445555666677778888')
    expect(req.headers.Origin).toBe('chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold')
    expect(req.headers.Cookie).toBe('muid=ABCDEF0123456789ABCDEF0123456789;')
    expect(req.configMessage).toContain('Path:speech.config')
    expect(req.ssmlMessage).toContain("voice name='zh-CN-XiaoyiNeural'")
    expect(req.ssmlMessage).toContain("rate='+15%'")
    expect(req.ssmlMessage).toContain('A &lt; B &amp; &quot;C&quot;')
    expect(formatEdgeProsodyRate(0.85)).toBe('-15%')
    expect(escapeEdgeSsmlText('hello\u0007world')).toBe('hello world')

    // Regression: queue IDs like `tts-0-1` MUST be replaced with a 32-hex no-dash UUID or Edge closes with WS 1002.
    const queueIdReq = buildEdgeTtsWebSocketRequest({
      text: '试听',
      voice: 'zh-CN-XiaoyiNeural',
      rate: 1,
      requestId: 'tts-0-1',
      connectionId: 'not-a-uuid'
    })
    expect(queueIdReq.requestId).toMatch(/^[0-9a-f]{32}$/)
    expect(queueIdReq.ssmlMessage).toContain(`X-RequestId:${queueIdReq.requestId}\r\n`)
    expect(queueIdReq.url).toMatch(/ConnectionId=[0-9a-f]{32}&/)
  })

  it('extracts MP3 bytes from length-prefixed Path:audio binary frames and ignores non-audio frames', () => {
    const header = 'X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n'
    const audio = Uint8Array.from([0xff, 0xf3, 0x64, 0xc4])
    const frame = new Uint8Array(2 + header.length + audio.length)
    frame[0] = (header.length >> 8) & 0xff
    frame[1] = header.length & 0xff
    for (let i = 0; i < header.length; i++) {
      frame[2 + i] = header.charCodeAt(i)
    }
    frame.set(audio, 2 + header.length)

    expect(parseEdgeBinaryAudioFrame(frame)).toEqual(audio)

    const nonAudioHeader = 'Path:turn.start\r\n'
    const nonAudioFrame = new Uint8Array(2 + nonAudioHeader.length + 2)
    nonAudioFrame[1] = nonAudioHeader.length
    for (let i = 0; i < nonAudioHeader.length; i++) {
      nonAudioFrame[2 + i] = nonAudioHeader.charCodeAt(i)
    }
    expect(parseEdgeBinaryAudioFrame(nonAudioFrame)).toBeNull()
  })

  it('retries Edge-TTS once with server Date clock-skew correction on HTTP 403', async () => {
    const seenUrls: string[] = []
    let attempt = 0
    const provider = new EdgeTtsProvider({
      fetchAudio: async (input) => {
        seenUrls.push(input.url)
        attempt += 1
        if (attempt === 1) {
          return {
            ok: false,
            statusCode: 403,
            serverDate: new Date(Date.now() + 600_000).toUTCString(),
            error: 'forbidden'
          }
        }
        return {
          ok: true,
          uri: 'file:///data/user/0/dev.orca.app.voice/cache/tts-1.mp3',
          bytes: 4096,
          chunks: 3
        }
      },
      cancelFetch: () => {}
    })

    const asset = await provider.synthesize({
      text: '测试时钟偏移重试',
      voice: 'zh-CN-XiaoyiNeural',
      locale: 'zh-CN',
      rate: 1,
      requestId: 'req-skew-1'
    })

    expect(attempt).toBe(2)
    expect(seenUrls[0]).not.toBe(seenUrls[1])
    expect(asset.kind).toBe('file')
    if (asset.kind === 'file') {
      expect(asset.bytes).toBe(4096)
    }
    expect(
      parseClockSkewSeconds(
        'Tue, 29 Dec 2026 15:40:47 GMT',
        Date.parse('Tue, 29 Dec 2026 15:40:00 GMT')
      )
    ).toBe(47)
  })
})

describe('P0-3: audio file URI path contract (single-slash file:/ and triple-slash file:///)', () => {
  it('resolves file:/// URIs, JVM single-slash file:/ URIs, and raw absolute paths consistently', () => {
    expect(
      resolveAudioFilePathFromUri('file:///data/user/0/dev.orca.app.voice/cache/tts-1.mp3')
    ).toBe('/data/user/0/dev.orca.app.voice/cache/tts-1.mp3')
    expect(
      resolveAudioFilePathFromUri('file:/data/user/0/dev.orca.app.voice/cache/tts-1.mp3')
    ).toBe('/data/user/0/dev.orca.app.voice/cache/tts-1.mp3')
    expect(resolveAudioFilePathFromUri('/data/user/0/dev.orca.app.voice/cache/tts-1.mp3')).toBe(
      '/data/user/0/dev.orca.app.voice/cache/tts-1.mp3'
    )
    expect(resolveAudioFilePathFromUri('   ')).toBeNull()
  })
})

describe('P0-1 & P0-2: official session tab and nativeChat frame contracts', () => {
  it('parses official RuntimeMobileSessionAgentTab (type: agent-session) and official AgentStatusEntry fields', () => {
    const agentStatus = {
      state: 'done',
      prompt: '',
      agentType: 'claude',
      paneKey: 'tab-term:leaf-1',
      stateHistory: [],
      updatedAt: 1000,
      stateStartedAt: 1000,
      providerSession: {
        key: 'session_id',
        id: 'claude-sess-42',
        transcriptPath: '/tmp/claude-42.jsonl'
      }
    } satisfies AgentStatusEntry

    const terminalTab = {
      type: 'terminal',
      id: 'tab-term',
      title: 'Claude Terminal',
      parentTabId: 'tab-term',
      leafId: 'leaf-1',
      status: 'ready',
      terminal: 'pty-handle-1',
      agentStatus,
      isActive: false
    } satisfies RuntimeMobileSessionTerminalClientTab

    const terminalLaunchFallbackTab = {
      type: 'terminal',
      id: 'tab-term-launch',
      title: 'Codex Launch',
      parentTabId: 'tab-term-launch',
      leafId: 'leaf-2',
      status: 'ready',
      terminal: 'pty-handle-2',
      launchAgent: 'codex',
      agentStatus: null,
      isActive: false
    } satisfies RuntimeMobileSessionTerminalClientTab

    const structuredTab = {
      type: 'agent-session',
      id: 'tab-structured',
      title: 'Bot Chat',
      sessionId: 'agent-sess-99',
      agent: 'codex',
      isActive: true
    } satisfies RuntimeMobileSessionAgentTab

    // Non-official `type: 'agent'` must NOT be accepted.
    const invalidLegacyTab = {
      type: 'agent',
      id: 'tab-invalid',
      title: 'Invalid',
      sessionId: 'bad-sess',
      agent: 'codex',
      isActive: false
    }

    const snap = extractSessionTargetsFromTabsPayload({
      activeTabId: 'tab-structured',
      tabs: [invalidLegacyTab, terminalTab, terminalLaunchFallbackTab, structuredTab]
    })

    expect(snap.targets.map((t) => t.tabId)).toEqual([
      'tab-term',
      'tab-term-launch',
      'tab-structured'
    ])

    const termTarget = snap.targets[0]
    expect(termTarget).toEqual({
      kind: 'terminal',
      tabId: 'tab-term',
      title: 'Claude Terminal',
      parentTabId: 'tab-term',
      leafId: 'leaf-1',
      terminalHandle: 'pty-handle-1',
      agent: 'claude',
      nativeSessionId: 'claude-sess-42',
      transcriptPath: '/tmp/claude-42.jsonl'
    })

    const launchTarget = snap.targets[1]
    expect(launchTarget).toEqual({
      kind: 'terminal',
      tabId: 'tab-term-launch',
      title: 'Codex Launch',
      parentTabId: 'tab-term-launch',
      leafId: 'leaf-2',
      terminalHandle: 'pty-handle-2',
      agent: 'codex',
      nativeSessionId: null,
      transcriptPath: null
    })

    const picked = pickVoiceChatTarget({
      targets: snap.targets,
      activeTabId: snap.activeTabId,
      selectedTabId: null
    })
    expect(picked).toEqual({
      kind: 'structured',
      tabId: 'tab-structured',
      title: 'Bot Chat',
      sessionId: 'agent-sess-99',
      agent: 'codex'
    })

    // Verify official NativeChatTranscriptFrame carries `lifecycle` (not `transcriptLifecycle`).
    const frame = {
      type: 'appended',
      messages: [],
      lifecycle: { state: 'completed', turnId: 'turn-1', timestamp: 2000 }
    } satisfies NativeChatTranscriptFrame
    expect(frame.lifecycle.state).toBe('completed')
  })
})

describe('P0-4 & P0-6: RPC client resolution for desktop, local/SSH, runtime server, and shared agents', () => {
  it('falls back to desktopClient when workspaceServer is null (local/SSH) and scopes shared agents via environmentId', () => {
    const desktop = { id: 'desktop' } as unknown as RpcClient
    const runtimeServer = { id: 'runtime-server' } as unknown as RpcClient
    const sharedScoped = { id: 'shared-env-1' } as unknown as RpcClient
    const createSharedClient = vi.fn(() => sharedScoped)

    // Local / SSH workspace (`server === null`) must use desktopClient, never null.
    const sshResolved = resolveVoiceChatRpcClient({
      desktopClient: desktop,
      desktopConnState: 'connected',
      server: null,
      createSharedClient
    })
    expect(sshResolved).toEqual({ client: desktop, connState: 'connected' })

    // Runtime server workspace uses server.client and server.state.
    const runtimeResolved = resolveVoiceChatRpcClient({
      desktopClient: desktop,
      desktopConnState: 'connected',
      server: { client: runtimeServer, state: 'connected' },
      createSharedClient
    })
    expect(runtimeResolved).toEqual({ client: runtimeServer, connState: 'connected' })

    // Shared agent session routes via createSharedClient(desktopClient, environmentId).
    const sharedResolved = resolveVoiceChatRpcClient({
      desktopClient: desktop,
      desktopConnState: 'connected',
      server: null,
      environmentId: 'env-teammate-7',
      createSharedClient
    })
    expect(createSharedClient).toHaveBeenCalledWith(desktop, 'env-teammate-7')
    expect(sharedResolved).toEqual({ client: sharedScoped, connState: 'connected' })
  })
})

describe('P0-5, P1-1 & P1-2: StructuredReplyTracker turn lifecycle, interrupt cancellation, history & subagent guards', () => {
  it('stops emitting deltas after stopListening (barge-in/timeout) and never truncates running turns at 3.8s', () => {
    vi.useFakeTimers()
    try {
      let nowMs = 10_000
      const deltas: string[] = []
      const completions: string[] = []
      const tracker = new StructuredReplyTracker(
        {
          onAssistantText: (text) => deltas.push(text),
          onTurnComplete: (text) => completions.push(text)
        },
        () => nowMs
      )

      // Turn 1: initial snapshot with old historical message BEFORE beginListening.
      tracker.beginListening()
      const lateSnapshot: AgentSessionSubscribeEvent = {
        type: 'snapshot',
        sessionId: 'sess-1',
        fence: 1,
        page: {
          sessionId: 'sess-1',
          epoch: 'ep-1',
          direction: 'tail',
          items: [
            makeAssistantItem({
              itemId: 'hist-1',
              sequence: 1,
              observedAt: 1_000,
              text: '历史旧回复绝对不应重读',
              state: 'completed'
            })
          ],
          removedItemIds: [],
          submissions: [],
          window: {
            oldest: null,
            newest: null,
            nextCursor: { epoch: 'ep-1', sequence: 1 }
          },
          hasOlder: false,
          hasNewer: false,
          latestTurn: {
            itemId: 'turn-old',
            observedAt: 1_000,
            turn: { turnId: 'turn-old', state: 'completed' }
          }
        }
      }
      tracker.applyEvent(lateSnapshot)
      expect(deltas).toEqual([])
      expect(completions).toEqual([])

      // Subagent item with agentId must be ignored while root agent is running.
      nowMs = 11_000
      const runningBatch: AgentSessionSubscribeEvent = {
        type: 'batch',
        sessionId: 'sess-1',
        fence: 2,
        latestTurn: {
          itemId: 'turn-new-1',
          observedAt: 10_500,
          turn: { turnId: 'turn-new-1', state: 'running' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 3 },
          removedItemIds: [],
          submissions: [],
          items: [
            makeAssistantItem({
              itemId: 'sub-1',
              sequence: 2,
              observedAt: 10_600,
              text: '子代理内部消息不应混播',
              agentId: 'worker-subagent-1',
              state: 'completed'
            }),
            makeAssistantItem({
              itemId: 'root-1',
              sequence: 3,
              observedAt: 10_700,
              text: '第一段主代理回复。',
              state: 'running'
            })
          ]
        }
      }
      tracker.applyEvent(runningBatch)
      expect(deltas).toEqual(['第一段主代理回复。'])

      // Advance well past 3.8s while turn is still `running`: must NOT prematurely complete!
      vi.advanceTimersByTime(REPLY_SETTLE_TIMEOUT_MS + 5_000)
      expect(completions).toEqual([])

      // Complete turn 1.
      tracker.applyEvent({
        type: 'batch',
        sessionId: 'sess-1',
        fence: 2,
        latestTurn: {
          itemId: 'turn-new-1',
          observedAt: 10_500,
          turn: { turnId: 'turn-new-1', state: 'completed' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 3 },
          removedItemIds: [],
          submissions: [],
          items: [
            makeAssistantItem({
              itemId: 'root-1',
              sequence: 3,
              observedAt: 10_700,
              text: '第一段主代理回复。第二段补充完成。',
              state: 'completed'
            })
          ]
        }
      })
      expect(completions).toEqual(['第一段主代理回复。第二段补充完成。'])

      // Turn 2: begin listening, receive first delta, then user interrupts via stopListening().
      nowMs = 20_000
      tracker.beginListening()
      tracker.applyEvent({
        type: 'batch',
        sessionId: 'sess-1',
        fence: 3,
        latestTurn: {
          itemId: 'turn-new-2',
          observedAt: 20_100,
          turn: { turnId: 'turn-new-2', state: 'running' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 4 },
          removedItemIds: [],
          submissions: [],
          items: [
            makeAssistantItem({
              itemId: 'root-2',
              sequence: 4,
              observedAt: 20_200,
              text: '第二轮前半句。',
              state: 'running'
            })
          ]
        }
      })
      expect(deltas).toHaveLength(3)

      // User taps Interrupt: stopListening must suppress all subsequent deltas from turn-new-2!
      tracker.stopListening()
      tracker.applyEvent({
        type: 'batch',
        sessionId: 'sess-1',
        fence: 3,
        latestTurn: {
          itemId: 'turn-new-2',
          observedAt: 20_100,
          turn: { turnId: 'turn-new-2', state: 'completed' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 4 },
          removedItemIds: [],
          submissions: [],
          items: [
            makeAssistantItem({
              itemId: 'root-2',
              sequence: 4,
              observedAt: 20_200,
              text: '第二轮前半句。被打断后的后续文字不应抢断麦克风。',
              state: 'completed'
            })
          ]
        }
      })
      expect(deltas).toHaveLength(3)
      expect(completions).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('P1-4: StreamingSentenceSplitter preserves text across closing Markdown syntax', () => {
  it('never drops characters when **bold** or [link](url) closes in a later streaming chunk', () => {
    const splitter = new StreamingSentenceSplitter()

    const c1 = splitter.pushFullText('**你好老板**，我已经查完了。正在检查 **重要')
    expect(c1).toEqual(['你好老板，我已经查完了。'])

    const c2 = splitter.pushFullText(
      '**你好老板**，我已经查完了。正在检查 **重要配置**，详见 [部署文档](https://example.com/doc)！\n```ts\nconst x = 1\n```\n最后一步已完成'
    )
    expect(c2).toEqual(['正在检查 重要配置，详见 部署文档！', '代码片段省略。'])

    const tail = splitter.flush()
    expect(tail).toEqual(['最后一步已完成'])
    expect(cleanMarkdownForSpeech('## 标题\n- 项目一')).toBe('标题\n项目一')
  })
})

describe('P1-3: TtsPlaybackQueue fallback, error propagation, and barge-in cancellation', () => {
  it('falls back to system TTS, reports error when fallback also fails, and cancels stale playback on stopAll', async () => {
    const played: string[] = []
    const errors: string[] = []
    let releaseFirstAudio: (() => void) | null = null
    let fallbackNotified = false
    let idleCount = 0
    let failPrimary = true
    let failSystemSpeak = false

    const primary: TtsProvider = {
      id: 'edge',
      displayName: 'Edge',
      requiresNetwork: true,
      synthesize: async (req): Promise<TtsAudioAsset> => {
        if (failPrimary) {
          throw new Error('network_offline')
        }
        return {
          kind: 'file',
          uri: `file:///cache/${req.requestId}.mp3`,
          providerId: 'edge',
          bytes: 1200,
          deleteAfterPlay: true
        }
      }
    }

    const fallback: TtsProvider = {
      id: 'system',
      displayName: 'System',
      requiresNetwork: false,
      synthesize: async (req): Promise<TtsAudioAsset> => ({
        kind: 'system-tts',
        text: req.text,
        locale: req.locale,
        rate: req.rate,
        providerId: 'system'
      })
    }

    const driver: VoiceAudioPlaybackDriver = {
      playAudioFile: async (uri) => {
        if (failSystemSpeak) {
          return { completed: false, error: 'audio_file_missing' }
        }
        played.push(`file:${uri}`)
        await new Promise<void>((resolve) => {
          releaseFirstAudio = resolve
        })
        return { completed: true }
      },
      stopAudio: () => {
        releaseFirstAudio?.()
      },
      isSystemTtsAvailable: async () => !failSystemSpeak,
      speakSystemTts: async ({ text }) => {
        if (failSystemSpeak) {
          return { completed: false, error: 'system_tts_unavailable' }
        }
        played.push(`system:${text}`)
        return { completed: true }
      },
      stopSystemTts: () => {},
      cancelAllFetches: () => {}
    }

    const queue = new TtsPlaybackQueue(
      () => ({
        primaryProvider: primary,
        fallbackProvider: fallback,
        voice: 'zh-CN-XiaoyiNeural',
        locale: 'zh-CN',
        rate: 1,
        autoFallback: true
      }),
      {
        onFallback: () => {
          fallbackNotified = true
        },
        onIdle: () => {
          idleCount += 1
        },
        onError: (err) => {
          errors.push(err)
        }
      },
      driver
    )

    // 1. Primary fails -> succeeds via system TTS fallback.
    queue.enqueue(['离线测试第一句。'])
    await new Promise((r) => setTimeout(r, 20))
    expect(fallbackNotified).toBe(true)
    expect(played).toEqual(['system:离线测试第一句。'])
    expect(idleCount).toBe(1)

    // 2. Both file playback AND system fallback fail -> BOTH reasons MUST be reported (never silently swallowed).
    failPrimary = false
    failSystemSpeak = true
    queue.enqueue(['双失败上报测试。'])
    await new Promise((r) => setTimeout(r, 20))
    expect(errors.length).toBe(1)
    expect(errors[0]).toContain('audio_file_missing')
    expect(errors[0]).toContain('[系统TTS]')
    expect(errors[0]).toContain('system_tts_unavailable')

    // 2b. Primary synthesis fails AND system TTS fallback fails -> BOTH Edge-TTS and System TTS reasons surface.
    failPrimary = true
    failSystemSpeak = true
    queue.enqueue(['合成和系统双失败。'])
    await new Promise((r) => setTimeout(r, 20))
    expect(errors.length).toBe(2)
    expect(errors[1]).toContain('[EdgeTTS]')
    expect(errors[1]).toContain('network_offline')
    expect(errors[1]).toContain('[系统TTS]')
    expect(errors[1]).toContain('system_tts_unavailable')

    // 3. Barge-in stopAll cancels queued second sentence cleanly.
    failPrimary = false
    failSystemSpeak = false
    queue.enqueue(['第一句正在播放。', '第二句不应在打断后播放。'])
    await new Promise((r) => setTimeout(r, 20))
    queue.stopAll()
    await new Promise((r) => setTimeout(r, 20))

    expect(played.filter((p) => p.startsWith('file:'))).toHaveLength(1)
    expect(queue.isBusy()).toBe(false)
  })
})
