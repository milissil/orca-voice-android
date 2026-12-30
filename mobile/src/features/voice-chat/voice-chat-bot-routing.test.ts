import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionAttachmentUploadCommitResult } from '../../../../src/shared/agent-session/agent-session-attachments'
import type {
  AgentSessionSendResult,
  AgentSessionSubscribeEvent
} from '../../../../src/shared/agent-session/agent-session-wire'
import type { AgentJournalRenderItem } from '../../../../src/shared/agent-session/journal/agent-session-journal-types'
import { chatPaneKey } from '../../../../src/shared/agent-session/view/chat-pane-address'
import { parseAgentSessionOperationTimestamp } from '../../../../src/shared/agent-session/lifecycle/operations/agent-session-host-authority'
import { SendBody } from '../../../../src/shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { SESSION_TABS_TAB_DELTA_RUNTIME_CAPABILITY } from '../../../../src/shared/remote-runtime/protocol/session-tabs-runtime-capabilities'
import type { RuntimeMobileSessionAgentTab } from '../../../../src/shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import { createSessionTabsTabDeltaEncoder } from '../../../../src/shared/remote-runtime/session-graph/session-tabs-tab-delta'
import { folderWorkspaceKey } from '../../../../src/shared/workspace/identity/workspace-scope'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import {
  extractSessionTargetsFromTabsPayload,
  fallbackTargetFromPaneKey,
  pickVoiceChatTarget
} from './session/session-target-selector'
import {
  resolveVoiceChatShellTarget,
  voiceChatRouteTargetKey
} from './session/voice-chat-route-target'
import {
  createStructuredVoiceChatChannel,
  createTerminalVoiceChatChannel,
  RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE,
  subscribeWorktreeVoiceChatTargets,
  UPLOAD_COMMIT_SETTLE_DELAY_MS
} from './session/voice-chat-session-bridge'

function makeBotAssistantItem(overrides: {
  itemId: string
  sequence: number
  observedAt: number
  text: string
  state?: 'running' | 'completed'
}): AgentJournalRenderItem {
  return {
    itemId: overrides.itemId,
    revision: 1,
    sequence: overrides.sequence,
    observedAt: overrides.observedAt,
    body: {
      kind: 'message',
      role: 'assistant',
      ...(overrides.state !== undefined ? { state: overrides.state } : {}),
      blocks: [{ type: 'text', text: overrides.text }]
    }
  }
}

describe('Bot Main Chat & Sub-Chat shell route resolution (h/[hostId]/index.tsx in-document sessions)', () => {
  it('resolves Bot Home Chat opened inside Host Document (?open=...) and hides on Host List / Items', () => {
    const botWorktreeId = folderWorkspaceKey('bot-demo')
    const homePaneKey = chatPaneKey('bot-home-sess-1')
    const openHref = `/h/host-1/session/${encodeURIComponent(botWorktreeId)}?paneKey=${encodeURIComponent(homePaneKey)}&standalone=1`

    // 1. Immediately on mount before BRIDGE_PAGE_LOCATION fires: resolves from `?open=...`.
    const initial = resolveVoiceChatShellTarget({
      hostId: 'host-1',
      route: { pathname: '/h/host-1', params: { open: openHref } },
      liveLocation: null
    })
    expect(initial).toEqual({
      kind: 'session',
      hostId: 'host-1',
      worktreeId: botWorktreeId,
      paneKey: homePaneKey
    })

    // 2. After web page clears `?open=...` before reporting location: rememberedOpenHref avoids flicker.
    const duringClear = resolveVoiceChatShellTarget({
      hostId: 'host-1',
      route: { pathname: '/h/host-1' },
      liveLocation: null,
      rememberedOpenHref: openHref
    })
    expect(duringClear).toEqual(initial)

    // 3. After useReportedPageLocation reports the live session href (which strips paneKey): stays resolved and retains initial paneKey fallback.
    const liveReported = resolveVoiceChatShellTarget({
      hostId: 'host-1',
      route: { pathname: '/h/host-1' },
      liveLocation: `/h/host-1/session/${encodeURIComponent(botWorktreeId)}?standalone=1`,
      rememberedOpenHref: openHref
    })
    expect(liveReported).toEqual({
      kind: 'session',
      hostId: 'host-1',
      worktreeId: botWorktreeId,
      paneKey: homePaneKey
    })
    expect(voiceChatRouteTargetKey(liveReported!)).toBe(`session:host-1:local:${botWorktreeId}`)

    // 4. Relayed Bot (executionHost=runtime:env-9) decodes executionHost cleanly.
    const relayed = resolveVoiceChatShellTarget({
      hostId: 'host-1',
      route: { pathname: '/h/host-1' },
      liveLocation: `/h/host-1/session/${encodeURIComponent(botWorktreeId)}?executionHost=${encodeURIComponent('runtime:env-9')}&standalone=1`
    })
    expect(relayed).toEqual({
      kind: 'session',
      hostId: 'host-1',
      worktreeId: botWorktreeId,
      executionHost: 'runtime:env-9'
    })

    // 5. Navigating back to Host List or Bot Items hides the overlay.
    expect(
      resolveVoiceChatShellTarget({
        hostId: 'host-1',
        route: { pathname: '/h/host-1' },
        liveLocation: '/h/host-1',
        rememberedOpenHref: openHref
      })
    ).toBeNull()
    expect(
      resolveVoiceChatShellTarget({
        hostId: 'host-1',
        route: { pathname: '/h/host-1' },
        liveLocation: `/h/host-1/items/${encodeURIComponent(botWorktreeId)}`
      })
    ).toBeNull()

    // 6. Direct Shared Agent route is NOT clobbered by useReportedPageLocation's generic `/h/<hostId>` fallback.
    const shared = resolveVoiceChatShellTarget({
      hostId: 'host-1',
      route: {
        pathname: '/h/host-1/shared/env-7/shared-sess-1',
        params: { title: '助手共享' }
      },
      liveLocation: '/h/host-1'
    })
    expect(shared).toEqual({
      kind: 'shared',
      hostId: 'host-1',
      environmentId: 'env-7',
      directSessionId: 'shared-sess-1',
      directSessionTitle: '助手共享'
    })
  })
})

describe('Bot Main Chat & Sub-Chat session.tabs isActive, delta decoding, and structured round-trip', () => {
  it('tracks Bot Main Chat and Sub-Chat switches via tab.isActive, paneKey fallback, and tabsDelta frames', async () => {
    const botWorktreeId = folderWorkspaceKey('bot-demo')
    const scope = `id:${botWorktreeId}`
    const homePaneKey = chatPaneKey('bot-home-sess-1')

    // Cold-start fallback before session.tabs.list arrives.
    const coldTarget = pickVoiceChatTarget({
      targets: [],
      activeTabId: null,
      selectedTabId: null,
      paneKey: homePaneKey
    })
    expect(coldTarget).toEqual(fallbackTargetFromPaneKey(homePaneKey))
    expect(coldTarget).toMatchObject({ kind: 'structured', sessionId: 'bot-home-sess-1' })

    const homeTab = {
      type: 'agent-session',
      id: 'slot-home',
      title: '主聊天',
      sessionId: 'bot-home-sess-1',
      agent: 'claude',
      isActive: true
    } satisfies RuntimeMobileSessionAgentTab

    const subChatTab1 = {
      type: 'agent-session',
      id: 'slot-sub-1',
      title: '子聊天 · 代码审查',
      sessionId: 'bot-sub-sess-2',
      agent: 'claude',
      isActive: false
    } satisfies RuntimeMobileSessionAgentTab

    const subChatTab2 = {
      type: 'agent-session',
      id: 'slot-sub-2',
      title: '子聊天 · 文档整理',
      sessionId: 'bot-sub-sess-3',
      agent: 'claude',
      isActive: false
    } satisfies RuntimeMobileSessionAgentTab

    // Official payload omits top-level `activeTabId` and marks active tab via `tab.isActive: true`.
    const snapHome = extractSessionTargetsFromTabsPayload({
      worktree: scope,
      tabs: [homeTab, subChatTab1, subChatTab2]
    })
    expect(snapHome.activeTabId).toBe('slot-home')
    expect(
      pickVoiceChatTarget({
        targets: snapHome.targets,
        activeTabId: snapHome.activeTabId,
        selectedTabId: null,
        paneKey: homePaneKey
      })
    ).toMatchObject({ kind: 'structured', sessionId: 'bot-home-sess-1', title: '主聊天' })

    // Simulate live `session.tabs.subscribe` with official delta encoder switching to Bot Sub-Chat 1.
    const encoder = createSessionTabsTabDeltaEncoder([SESSION_TABS_TAB_DELTA_RUNTIME_CAPABILITY])
    const streamHook: { listener: ((payload: unknown) => void) | null } = { listener: null }
    const listCalls: unknown[] = []
    const fakeClient = {
      sendRequest: vi.fn(async (method: string, params: unknown) => {
        if (method === 'session.tabs.list') {
          listCalls.push(params)
          return {
            ok: true,
            result: { worktree: scope, tabs: [homeTab, subChatTab1, subChatTab2] }
          }
        }
        return { ok: false, error: { code: 'unexpected', message: method } }
      }),
      subscribe: vi.fn((method: string, _params: unknown, listener: (payload: unknown) => void) => {
        if (method === 'session.tabs.subscribe') {
          streamHook.listener = listener
        }
        return () => {
          streamHook.listener = null
        }
      }),
      onStateChange: vi.fn(() => () => {})
    } as unknown as RpcClient

    const updates: Array<{ activeTabId: string | null; count: number; activeSessionId?: string }> =
      []
    const stop = subscribeWorktreeVoiceChatTargets({
      client: fakeClient,
      worktreeId: botWorktreeId,
      onUpdate: (snap) => {
        const picked = pickVoiceChatTarget({
          targets: snap.targets,
          activeTabId: snap.activeTabId,
          selectedTabId: null,
          paneKey: homePaneKey
        })
        updates.push({
          activeTabId: snap.activeTabId,
          count: snap.targets.length,
          activeSessionId: picked?.kind === 'structured' ? picked.sessionId : undefined
        })
      }
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(listCalls).toEqual([{ worktree: scope }])

    // Push initial full snapshot then a delta frame activating Bot Sub-Chat 1 (reusing unchanged subChatTab2).
    const fullFrame = encoder.full({
      type: 'snapshot',
      worktree: scope,
      tabs: [homeTab, subChatTab1, subChatTab2]
    })
    streamHook.listener?.(fullFrame)

    const deltaFrame = encoder.update({
      type: 'updated',
      worktree: scope,
      tabs: [{ ...homeTab, isActive: false }, { ...subChatTab1, isActive: true }, subChatTab2]
    })
    expect('tabsDelta' in deltaFrame).toBe(true)
    streamHook.listener?.(deltaFrame)

    // Non-tabs error frame must NOT wipe existing targets.
    streamHook.listener?.({ type: 'error', message: 'transient' })
    await new Promise((r) => setTimeout(r, 10))

    stop()

    expect(updates.some((u) => u.activeSessionId === 'bot-home-sess-1')).toBe(true)
    expect(updates.some((u) => u.activeSessionId === 'bot-sub-sess-2')).toBe(true)
    expect(updates.every((u) => u.count === 3)).toBe(true)
  })

  it('completes a Bot Main Chat send and streaming assistant reply cycle through createStructuredVoiceChatChannel', async () => {
    const botSessionId = 'bot-home-sess-demo'
    const streamHook: { listener: ((payload: unknown) => void) | null } = { listener: null }
    const sentParams: unknown[] = []

    const fakeClient = {
      sendRequest: vi.fn(async (method: string, params: unknown) => {
        if (method === 'agentSession.holdTranscript') {
          return { ok: true, result: { held: true } }
        }
        if (method === 'agentSession.releaseTranscript') {
          return { ok: true, result: { released: true } }
        }
        if (method === 'agentSession.send') {
          sentParams.push(params)
          const req = params as {
            envelope: {
              clientOperationId: string
              expectedRuntimeFence: number | null
              payloadFingerprint: string
            }
          }
          const value = {
            clientMessageId: req.envelope.clientOperationId,
            submission: {
              clientMessageId: req.envelope.clientOperationId,
              fence: req.envelope.expectedRuntimeFence ?? 1,
              payloadFingerprint: req.envelope.payloadFingerprint,
              dispatchState: 'accepted',
              providerItemId: 'user-msg-1',
              reason: null,
              submittedAt: Date.now(),
              resolvedAt: Date.now()
            }
          } satisfies AgentSessionSendResult
          return {
            ok: true,
            result: {
              ok: true,
              value
            }
          }
        }
        return { ok: false, error: { code: 'unexpected', message: method } }
      }),
      subscribe: vi.fn((method: string, _params: unknown, listener: (payload: unknown) => void) => {
        if (method === 'agentSession.subscribe') {
          streamHook.listener = listener
        }
        return () => {
          streamHook.listener = null
        }
      }),
      onStateChange: vi.fn(() => () => {})
    } as unknown as RpcClient

    const partials: string[] = []
    const completed: string[] = []
    const latestReplies: string[] = []
    const errors: string[] = []

    const channel = createStructuredVoiceChatChannel({
      client: fakeClient,
      sessionId: botSessionId,
      callbacks: {
        onAssistantText: (text) => partials.push(text),
        onTurnComplete: (text) => completed.push(text),
        onLatestAssistantReply: (text) => latestReplies.push(text),
        onError: (msg) => errors.push(msg)
      }
    })

    await new Promise((r) => setTimeout(r, 15))
    expect(streamHook.listener).not.toBeNull()

    // Initial snapshot establishing runtimeFence = 7 and a historical Bot turn.
    const initSnapshot = {
      type: 'snapshot',
      sessionId: botSessionId,
      fence: 7,
      page: {
        sessionId: botSessionId,
        epoch: 'ep-demo',
        direction: 'tail',
        items: [
          makeBotAssistantItem({
            itemId: 'old-1',
            sequence: 1,
            observedAt: 100,
            state: 'completed',
            text: '历史消息不应重读'
          })
        ],
        removedItemIds: [],
        submissions: [],
        window: {
          oldest: null,
          newest: null,
          nextCursor: { epoch: 'ep-demo', sequence: 1 }
        },
        hasOlder: false,
        hasNewer: false,
        latestTurn: {
          itemId: 'turn-old',
          observedAt: 100,
          turn: { turnId: 'turn-old', state: 'completed' }
        }
      }
    } satisfies AgentSessionSubscribeEvent
    streamHook.listener?.(initSnapshot)

    // Start listening and send spoken user text to Bot Main Chat.
    channel.beginListeningForReply()
    const sendResult = await channel.sendMessage('助手，今天北京天气怎么样？')
    expect(sendResult).toEqual({ ok: true })
    expect(sentParams).toHaveLength(1)
    expect(sentParams[0]).toMatchObject({
      envelope: {
        sessionId: botSessionId,
        expectedRuntimeFence: 7
      }
    })

    // Bot streams reply and completes turn via official `batch` frames.
    const now = Date.now()
    const runningBatch = {
      type: 'batch',
      sessionId: botSessionId,
      fence: 7,
      latestTurn: {
        itemId: 'turn-new',
        observedAt: now,
        turn: { turnId: 'turn-new', state: 'running' }
      },
      batch: {
        cursor: { epoch: 'ep-demo', sequence: 2 },
        removedItemIds: [],
        submissions: [],
        items: [
          makeBotAssistantItem({
            itemId: 'reply-1',
            sequence: 2,
            observedAt: now,
            state: 'running',
            text: '今天北京晴朗微风。'
          })
        ]
      }
    } satisfies AgentSessionSubscribeEvent
    streamHook.listener?.(runningBatch)

    const completedBatch = {
      type: 'batch',
      sessionId: botSessionId,
      fence: 7,
      latestTurn: {
        itemId: 'turn-new',
        observedAt: now + 20,
        turn: { turnId: 'turn-new', state: 'completed' }
      },
      batch: {
        cursor: { epoch: 'ep-demo', sequence: 3 },
        removedItemIds: [],
        submissions: [],
        items: [
          makeBotAssistantItem({
            itemId: 'reply-1',
            sequence: 3,
            observedAt: now + 20,
            state: 'completed',
            text: '今天北京晴朗微风。气温 18 度，适合出门。'
          })
        ]
      }
    } satisfies AgentSessionSubscribeEvent
    streamHook.listener?.(completedBatch)

    channel.dispose()

    expect(errors).toEqual([])
    expect(latestReplies[0]).toBe('历史消息不应重读')
    expect(latestReplies[latestReplies.length - 1]).toBe('今天北京晴朗微风。气温 18 度，适合出门。')
    expect(partials).toEqual(['今天北京晴朗微风。', '今天北京晴朗微风。气温 18 度，适合出门。'])
    expect(completed).toEqual(['今天北京晴朗微风。气温 18 度，适合出门。'])
  })

  it('uploads multi-chunk raw audio via agentSessionAttachment.upload* and sends desktop path reference through agentSession.send', async () => {
    const botSessionId = 'bot-home-sess-demo'
    const storedDesktopPath =
      'C:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-attachments\\0b6f8a52-4a3e-4c4e-9a59-1d5d1f2b8c0a\\voice-1700000000000.m4a'
    const rawAudioBytes = Buffer.alloc(420_000, 0x5a)
    rawAudioBytes.write('ftypM4A ', 4, 'ascii')
    const base64Audio = rawAudioBytes.toString('base64')

    const streamHook: { listener: ((payload: unknown) => void) | null } = { listener: null }
    const startCalls: unknown[] = []
    const appendOffsets: number[] = []
    const receivedChunks: Buffer[] = []
    const sentMessages: unknown[] = []
    let uploadCommitAtMs = 0
    let sendAtMs = 0

    const fakeClient = {
      sendRequest: vi.fn(async (method: string, params: unknown) => {
        if (method === 'agentSession.holdTranscript') {
          return { ok: true, result: { held: true } }
        }
        if (method === 'agentSession.releaseTranscript') {
          return { ok: true, result: { released: true } }
        }
        if (method === 'agentSessionAttachment.uploadStart') {
          startCalls.push(params)
          return { ok: true, result: { uploadId: '0b6f8a52-4a3e-4c4e-9a59-1d5d1f2b8c0a' } }
        }
        if (method === 'agentSessionAttachment.uploadAppend') {
          const req = params as { uploadId: string; offset: number; contentBase64: string }
          appendOffsets.push(req.offset)
          receivedChunks.push(Buffer.from(req.contentBase64, 'base64'))
          return { ok: true, result: { offset: req.offset } }
        }
        if (method === 'agentSessionAttachment.uploadCommit') {
          uploadCommitAtMs = Date.now()
          const committed = {
            path: storedDesktopPath,
            name: 'voice-1700000000000.m4a',
            byteLength: rawAudioBytes.byteLength
          } satisfies AgentSessionAttachmentUploadCommitResult
          return { ok: true, result: committed }
        }
        if (method === 'agentSession.send') {
          sendAtMs = Date.now()
          sentMessages.push(params)
          const req = params as {
            envelope: {
              clientOperationId: string
              expectedRuntimeFence: number | null
              payloadFingerprint: string
            }
          }
          const value = {
            clientMessageId: req.envelope.clientOperationId,
            submission: {
              clientMessageId: req.envelope.clientOperationId,
              fence: req.envelope.expectedRuntimeFence ?? 1,
              payloadFingerprint: req.envelope.payloadFingerprint,
              dispatchState: 'accepted',
              providerItemId: 'user-audio-msg-1',
              reason: null,
              submittedAt: Date.now(),
              resolvedAt: Date.now()
            }
          } satisfies AgentSessionSendResult
          return { ok: true, result: { ok: true, value } }
        }
        return { ok: false, error: { code: 'unexpected', message: method } }
      }),
      subscribe: vi.fn((method: string, _params: unknown, listener: (payload: unknown) => void) => {
        if (method === 'agentSession.subscribe') {
          streamHook.listener = listener
        }
        return () => {
          streamHook.listener = null
        }
      }),
      onStateChange: vi.fn(() => () => {})
    } as unknown as RpcClient

    const channel = createStructuredVoiceChatChannel({
      client: fakeClient,
      sessionId: botSessionId,
      callbacks: {
        onAssistantText: () => {},
        onTurnComplete: () => {},
        onError: () => {}
      }
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(channel.supportsRawAudio).toBe(true)

    // Cold-start fence wait: call sendAudioMessage BEFORE initial snapshot arrives, then deliver snapshot with fence=11.
    channel.beginListeningForReply()
    const sendPromise = channel.sendAudioMessage({
      fileName: 'voice-1700000000000.m4a',
      base64: base64Audio,
      durationMs: 4_200
    })
    setTimeout(() => {
      streamHook.listener?.({
        type: 'snapshot',
        sessionId: botSessionId,
        fence: 11,
        page: {
          sessionId: botSessionId,
          epoch: 'ep-demo',
          direction: 'tail',
          items: [],
          removedItemIds: [],
          submissions: [],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'ep-demo', sequence: 0 } },
          hasOlder: false,
          hasNewer: false,
          latestTurn: null
        }
      } satisfies AgentSessionSubscribeEvent)
    }, 25)
    const res = await sendPromise

    expect(res).toEqual({ ok: true, uploadedPath: storedDesktopPath })
    expect(startCalls).toEqual([
      {
        sessionId: botSessionId,
        name: 'voice-1700000000000.m4a',
        byteLength: rawAudioBytes.byteLength
      }
    ])
    // 420 KB exceeds the 384 KiB single chunk size -> must split into exactly 2 chunks and reassemble identically.
    expect(appendOffsets).toEqual([0, 393_216])
    expect(Buffer.concat(receivedChunks).equals(rawAudioBytes)).toBe(true)

    expect(sentMessages).toHaveLength(1)
    const sentPayload = sentMessages[0] as {
      envelope: { clientOperationId: string; expectedRuntimeFence: number | null }
      body: unknown
    }
    // Critical regression guard: clientOperationId MUST satisfy desktop's `<13-digit-ts>-<32-hex>` ledger parser!
    expect(
      parseAgentSessionOperationTimestamp(sentPayload.envelope.clientOperationId)
    ).not.toBeNull()
    expect(sentPayload.envelope.expectedRuntimeFence).toBe(11)
    expect(UPLOAD_COMMIT_SETTLE_DELAY_MS).toBe(250)
    expect(uploadCommitAtMs).toBeGreaterThan(0)
    expect(sendAtMs - uploadCommitAtMs).toBeGreaterThanOrEqual(200)
    const parsedBody = SendBody.parse(sentPayload.body)
    expect(parsedBody.blocks).toHaveLength(1)
    expect(parsedBody.blocks[0]?.type).toBe('text')
    if (parsedBody.blocks[0]?.type === 'text') {
      expect(parsedBody.blocks[0].text).toBe(`听原声 · 4.2s · 410 KB：\n${storedDesktopPath}`)
    }

    // Refusal error transparency: desktop refusal code + reason must surface instead of bare "你的消息未发送".
    const origSendRequest = fakeClient.sendRequest
    fakeClient.sendRequest = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'agentSession.send') {
        return {
          ok: true as const,
          result: {
            ok: false,
            refusal: {
              code: 'agent_session_operation_invalid',
              message: 'Operation id invalid',
              details: { reason: 'operationIdInvalid' }
            }
          }
        }
      }
      return origSendRequest(method, params)
    }) as RpcClient['sendRequest']
    const refusedRes = await channel.sendMessage('refusal diagnostic check')
    expect(refusedRes.ok).toBe(false)
    expect(refusedRes.error).toContain('[agentSession.send]')
    expect(refusedRes.error).toContain('agent_session_operation_invalid/operationIdInvalid')
    expect(refusedRes.error).toContain('fence=11')
    fakeClient.sendRequest = origSendRequest

    // Cancellation before send must suppress agentSession.send.
    let cancelAfterUpload = false
    const cancelledRes = await channel.sendAudioMessage({
      fileName: 'voice-cancel.m4a',
      base64: Buffer.from('tiny').toString('base64'),
      durationMs: 1_000,
      isCancelled: () => {
        const hit = cancelAfterUpload
        cancelAfterUpload = true
        return hit
      }
    })
    expect(cancelledRes).toEqual({ ok: false, cancelled: true })
    expect(sentMessages).toHaveLength(1)

    channel.dispose()

    // Terminal sessions must cleanly refuse raw audio without writing any dead path to terminal.write.
    const terminalWriteSpy = vi.fn()
    const terminalClient = {
      sendRequest: terminalWriteSpy,
      subscribe: vi.fn(() => () => {}),
      onStateChange: vi.fn(() => () => {})
    } as unknown as RpcClient
    const termChannel = createTerminalVoiceChatChannel({
      client: terminalClient,
      terminalHandle: 'pty-1',
      agent: null,
      nativeSessionId: null,
      transcriptPath: null,
      callbacks: {
        onAssistantText: () => {},
        onTurnComplete: () => {},
        onError: () => {}
      }
    })
    expect(termChannel.supportsRawAudio).toBe(false)
    const termRes = await termChannel.sendAudioMessage({
      fileName: 'voice-1.m4a',
      base64: 'AAAA',
      durationMs: 1_200
    })
    expect(termRes).toEqual({ ok: false, error: RAW_AUDIO_UNSUPPORTED_SESSION_MESSAGE })
    expect(terminalWriteSpy).not.toHaveBeenCalled()
    termChannel.dispose()
  })
})
