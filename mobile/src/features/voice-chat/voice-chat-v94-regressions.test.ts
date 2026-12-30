import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionSubscribeEvent } from '../../../../src/shared/agent-session/agent-session-wire'
import { computeAnchoredCardLayout } from './components/floating-dock-geometry'
import {
  extractTextFromStructuredItem,
  isSilentNoReplyToken,
  StructuredReplyTracker
} from './session/structured-reply-tracker'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import { VoiceChatEngine, type VoiceChatRecorderDriver } from './voice-chat-engine'
import { STREAM_STALL_ERROR_TEXT, STREAM_STALL_TIMEOUT_MS } from './voice-chat-reply-coordinator'

describe('v0.0.94 regressions: in-place orb expansion, NO_REPLY filter, 60s watchdog, and session-switch unread speak', () => {
  it('expands the voice card in-place from the orb anchor (left->right, right->left, upper->down, lower->upward lift) clamped above keyboard', () => {
    const bottomLeft = computeAnchoredCardLayout({
      orbX: 10,
      orbY: 660,
      orbWidth: 54,
      orbHeight: 54,
      orbEdge: 'left',
      cardWidth: 376,
      cardHeight: 196,
      windowWidth: 400,
      windowHeight: 860,
      safeTop: 100,
      safeBottom: 24,
      keyboardHeight: 0,
      horizontalMargin: 12,
      bottomComposerReserve: 88
    })
    expect(bottomLeft.expandHorizontal).toBe('right')
    expect(bottomLeft.expandVertical).toBe('up')
    expect(bottomLeft.left).toBe(12)
    expect(bottomLeft.top).toBe(660 + 54 - 196)
    expect(bottomLeft.top).toBeGreaterThan(400)
    expect(bottomLeft.top + bottomLeft.height).toBeLessThanOrEqual(860 - 24 - 88)

    const topRight = computeAnchoredCardLayout({
      orbX: 734,
      orbY: 130,
      orbWidth: 54,
      orbHeight: 54,
      orbEdge: 'right',
      cardWidth: 400,
      cardHeight: 190,
      windowWidth: 800,
      windowHeight: 1000,
      safeTop: 96,
      safeBottom: 24,
      keyboardHeight: 0,
      horizontalMargin: 12,
      bottomComposerReserve: 88
    })
    expect(topRight.expandHorizontal).toBe('left')
    expect(topRight.expandVertical).toBe('down')
    expect(topRight.left + topRight.width).toBe(788) // right edge clamped cleanly inside 800 - 12 margin
    expect(topRight.top).toBe(130)

    const withKeyboard = computeAnchoredCardLayout({
      orbX: 10,
      orbY: 660,
      orbWidth: 54,
      orbHeight: 54,
      orbEdge: 'left',
      cardWidth: 376,
      cardHeight: 200,
      windowWidth: 400,
      windowHeight: 860,
      safeTop: 100,
      safeBottom: 24,
      keyboardHeight: 300,
      horizontalMargin: 12,
      bottomComposerReserve: 76
    })
    const expectedMaxTop = 860 - 200 - 24 - 300 - 76
    expect(withKeyboard.top).toBeLessThanOrEqual(expectedMaxTop)
    expect(withKeyboard.top).toBeGreaterThanOrEqual(100)

    const shortLandscape = computeAnchoredCardLayout({
      orbX: 10,
      orbY: 220,
      orbWidth: 54,
      orbHeight: 54,
      orbEdge: 'left',
      cardWidth: 360,
      cardHeight: 210,
      windowWidth: 720,
      windowHeight: 360,
      safeTop: 72,
      safeBottom: 16,
      keyboardHeight: 0,
      horizontalMargin: 12,
      bottomComposerReserve: 88
    })
    expect(shortLandscape.top).toBe(72)
  })

  it('filters NO_REPLY completely, extends streaming stall watchdog to 60s with tool heartbeats + auto-clear, and auto-speaks unread latest reply once on session switch', async () => {
    vi.useFakeTimers()
    try {
      expect(isSilentNoReplyToken('NO_REPLY')).toBe(true)
      expect(isSilentNoReplyToken('  no_reply \r\n')).toBe(true)
      expect(isSilentNoReplyToken('已过滤 NO_REPLY 占位词')).toBe(false)
      expect(
        extractTextFromStructuredItem({
          itemId: 'nr-1',
          revision: 1,
          sequence: 1,
          observedAt: 1000,
          body: {
            kind: 'message',
            role: 'assistant',
            state: 'completed',
            blocks: [{ type: 'text', text: 'NO_REPLY\n' }]
          }
        })
      ).toBe('')

      let busy = false
      const enqueued: string[][] = []
      const driver: VoiceChatRecorderDriver = {
        requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: true })),
        startRecorderMonitoring: vi.fn(async () => ({
          started: true,
          capturing: true,
          sampleRate: 16_000
        })),
        beginRecorderCapture: vi.fn(() => ({ capturing: true })),
        discardRecorderCapture: vi.fn(() => true),
        finishRecorderCapture: vi.fn(async () => ({
          ok: true as const,
          path: '/cache/w.m4a',
          uri: 'file:///cache/w.m4a',
          fileName: 'w.m4a',
          mimeType: 'audio/mp4',
          format: 'm4a' as const,
          bytes: 2048,
          durationMs: 900
        })),
        stopRecorder: vi.fn(),
        readAudioFileBase64: vi.fn(async () => ({ ok: true as const, base64: 'AAAA', bytes: 3 })),
        deleteRecordedAudioFile: vi.fn(() => true),
        cleanupAudioCache: vi.fn()
      }

      const engine = new VoiceChatEngine({
        isPlatformSupported: () => true,
        getNativeDriver: () => driver,
        getAppState: () => 'active',
        playbackQueue: {
          enqueue: (sentences) => {
            busy = true
            enqueued.push([...sentences])
          },
          stopAll: () => {
            busy = false
          },
          isBusy: () => busy,
          dispose: vi.fn()
        }
      })

      const makeSessionChannel = (sessionId: string) => {
        const tracker = new StructuredReplyTracker({
          onAssistantText: (t) => engine.handleAssistantText(t),
          onTurnComplete: (t) => engine.handleTurnComplete(t),
          onLatestAssistantReply: (t, meta) => engine.handleLatestAssistantReply(t, meta),
          onTurnActivity: (act) => engine.handleTurnActivity(act),
          onInitialSnapshotProcessed: () => engine.handleInitialSnapshotProcessed()
        })
        const channel: VoiceChatSessionChannel = {
          sessionId,
          supportsRawAudio: true,
          sendMessage: vi.fn(async () => ({ ok: true })),
          sendAudioMessage: vi.fn(async () => ({ ok: true, uploadedPath: `C:\\${sessionId}.m4a` })),
          beginListeningForReply: () => tracker.beginListening(),
          stopListeningForReply: () => tracker.stopListening(),
          dispose: () => tracker.dispose()
        }
        return { channel, tracker }
      }

      const makeSnapshot = (
        sessionId: string,
        items: Array<{ itemId: string; sequence: number; text: string }>
      ): AgentSessionSubscribeEvent => ({
        type: 'snapshot',
        sessionId,
        fence: 1,
        page: {
          sessionId,
          epoch: 'ep-1',
          direction: 'tail',
          items: items.map((it) => ({
            itemId: it.itemId,
            revision: 1,
            sequence: it.sequence,
            observedAt: 1_000 + it.sequence * 100,
            body: {
              kind: 'message',
              role: 'assistant',
              state: 'completed',
              blocks: [{ type: 'text', text: it.text }]
            }
          })),
          removedItemIds: [],
          submissions: [],
          window: {
            oldest: null,
            newest: null,
            nextCursor: { epoch: 'ep-1', sequence: items.length }
          },
          hasOlder: false,
          hasNewer: false,
          latestTurn: {
            itemId: `turn-${sessionId}`,
            observedAt: 2_000,
            turn: { turnId: `turn-${sessionId}`, state: 'completed' }
          }
        }
      })

      // Cold start on session A with existing history -> MUST NOT auto-speak old history!
      const sessA = makeSessionChannel('sess-A')
      engine.setChannel(sessA.channel)
      await engine.startInMode('manual')
      sessA.tracker.applyEvent(
        makeSnapshot('sess-A', [{ itemId: 'a-old', sequence: 1, text: '昨天留下的旧消息。' }])
      )
      expect(enqueued).toHaveLength(0)
      expect(engine.getSnapshot().lastReplyText).toBe('昨天留下的旧消息。')

      // NO_REPLY arriving in session A must NOT speak AND must NOT overwrite lastReplyText!
      engine.handleLatestAssistantReply('NO_REPLY  \n', {
        itemId: 'a-nr',
        isInitialSnapshot: false,
        itemCompleted: true
      })
      engine.handleAssistantText('NO_REPLY')
      engine.handleTurnComplete('NO_REPLY\n')
      expect(enqueued).toHaveLength(0)
      expect(engine.getSnapshot().lastReplyText).toBe('昨天留下的旧消息。')

      // 60s streaming watchdog + tool heartbeat + stale error auto-clear
      expect(STREAM_STALL_TIMEOUT_MS).toBe(60_000)
      engine.handleAssistantText('第一句已经准备好了，请听我为你播报。')
      expect(enqueued).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(engine.getSnapshot().errorMessage).toBeNull()

      engine.handleTurnActivity({ turnRunning: true, hasRunningTools: true })
      await vi.advanceTimersByTimeAsync(50_000)
      expect(engine.getSnapshot().errorMessage).toBeNull()

      engine.handleTurnActivity({ turnRunning: true, hasRunningTools: false })
      await vi.advanceTimersByTimeAsync(60_500)
      expect(engine.getSnapshot().errorMessage).toBe(STREAM_STALL_ERROR_TEXT)

      engine.handleAssistantText('第一句已经准备好了，请听我为你播报。真实后续回复到了。')
      expect(engine.getSnapshot().errorMessage).toBeNull()
      busy = false
      engine.handlePlaybackIdle()

      engine.handleAssistantText(
        '第一句已经准备好了，请听我为你播报。真实后续回复到了。再测一句长一点的话。'
      )
      await vi.advanceTimersByTimeAsync(60_500)
      expect(engine.getSnapshot().errorMessage).toBe(STREAM_STALL_ERROR_TEXT)
      engine.handleSpeakingSentence('新一句开始播报', 'edge', false)
      expect(engine.getSnapshot().errorMessage).toBeNull()
      busy = false
      engine.handlePlaybackIdle()

      // Switch active session A -> B (simulating React effect teardown setChannel(null) -> setChannel(B)):
      // B has unread latest reply b-2 -> MUST auto-speak ONLY b-2 ONCE!
      const spokenBeforeSwitch = enqueued.length
      engine.setChannel(null)
      const sessB = makeSessionChannel('sess-B')
      engine.setChannel(sessB.channel)
      sessB.tracker.applyEvent(
        makeSnapshot('sess-B', [
          { itemId: 'b-1', sequence: 1, text: 'B 的更早历史消息。' },
          { itemId: 'b-2', sequence: 2, text: 'B 刚回完的最新消息。' }
        ])
      )
      expect(enqueued).toHaveLength(spokenBeforeSwitch + 1)
      expect(enqueued[enqueued.length - 1]!.join('')).toBe('B 刚回完的最新消息。')
      busy = false
      engine.handlePlaybackIdle()

      // Switch B -> A -> B with NO new messages -> MUST NOT repeat either A or B!
      const spokenAfterB = enqueued.length
      engine.setChannel(null)
      const sessA2 = makeSessionChannel('sess-A')
      engine.setChannel(sessA2.channel)
      sessA2.tracker.applyEvent(
        makeSnapshot('sess-A', [{ itemId: 'a-old', sequence: 1, text: '昨天留下的旧消息。' }])
      )
      expect(enqueued).toHaveLength(spokenAfterB)

      engine.setChannel(null)
      const sessB2 = makeSessionChannel('sess-B')
      engine.setChannel(sessB2.channel)
      sessB2.tracker.applyEvent(
        makeSnapshot('sess-B', [
          { itemId: 'b-1', sequence: 1, text: 'B 的更早历史消息。' },
          { itemId: 'b-2', sequence: 2, text: 'B 刚回完的最新消息。' }
        ])
      )
      expect(enqueued).toHaveLength(spokenAfterB)

      // Switch to session C whose only reply is NO_REPLY -> MUST NOT speak!
      engine.setChannel(null)
      const sessC = makeSessionChannel('sess-C')
      engine.setChannel(sessC.channel)
      sessC.tracker.applyEvent(
        makeSnapshot('sess-C', [{ itemId: 'c-nr', sequence: 1, text: 'NO_REPLY' }])
      )
      expect(enqueued).toHaveLength(spokenAfterB)

      // Switch back to B after B received a brand-new reply b-3 -> auto-speaks b-3 ONCE!
      engine.setChannel(null)
      const sessB3 = makeSessionChannel('sess-B')
      engine.setChannel(sessB3.channel)
      sessB3.tracker.applyEvent(
        makeSnapshot('sess-B', [
          { itemId: 'b-2', sequence: 2, text: 'B 刚回完的最新消息。' },
          { itemId: 'b-3', sequence: 3, text: 'B 又有了一条全新回复。' }
        ])
      )
      expect(enqueued).toHaveLength(spokenAfterB + 1)
      expect(enqueued[enqueued.length - 1]!.join('')).toBe('B 又有了一条全新回复。')

      sessA.channel.dispose()
      sessB.channel.dispose()
      sessA2.channel.dispose()
      sessB2.channel.dispose()
      sessC.channel.dispose()
      sessB3.channel.dispose()
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps AudioRecord OFF in manual/ptt idle standby, opens on demand with immediate capture, releases immediately, and suppresses meter churn when collapsed', async () => {
    vi.useFakeTimers()
    try {
      const startRecorderMonitoring = vi.fn(async () => ({
        started: true,
        capturing: true,
        sampleRate: 16_000
      }))
      const stopRecorder = vi.fn()
      const setRecorderLevelProfile = vi.fn()
      const onKeepAwakeChange = vi.fn()
      const startBackgroundCallService = vi.fn(async () => ({
        started: true,
        overlayGranted: true
      }))

      const driver: VoiceChatRecorderDriver = {
        requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: true })),
        startRecorderMonitoring,
        beginRecorderCapture: vi.fn(() => ({ capturing: true })),
        discardRecorderCapture: vi.fn(() => true),
        finishRecorderCapture: vi.fn(async () => ({
          ok: true as const,
          path: '/cache/m.m4a',
          uri: 'file:///cache/m.m4a',
          fileName: 'm.m4a',
          mimeType: 'audio/mp4',
          format: 'm4a' as const,
          bytes: 2048,
          durationMs: 1100
        })),
        stopRecorder,
        readAudioFileBase64: vi.fn(async () => ({ ok: true as const, base64: 'AAAA', bytes: 3 })),
        deleteRecordedAudioFile: vi.fn(() => true),
        cleanupAudioCache: vi.fn(),
        setRecorderLevelProfile,
        getBackgroundCallPermissionsAsync: vi.fn(async () => ({
          recordAudioGranted: true,
          overlayGranted: true,
          notificationsGranted: true,
          batteryOptimizationIgnored: true,
          androidApiLevel: 35
        })),
        startBackgroundCallService,
        stopBackgroundCallService: vi.fn(() => true),
        updateBackgroundCallService: vi.fn(() => true)
      }

      const snapshots: number[] = []
      const engine = new VoiceChatEngine({
        isPlatformSupported: () => true,
        getNativeDriver: () => driver,
        getAppState: () => 'active',
        onKeepAwakeChange,
        onSnapshot: () => {
          snapshots.push(Date.now())
        },
        playbackQueue: {
          enqueue: vi.fn(),
          stopAll: vi.fn(),
          isBusy: () => false,
          dispose: vi.fn()
        }
      })

      const channel: VoiceChatSessionChannel = {
        sessionId: 'sess-battery',
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: vi.fn(async () => ({ ok: true, uploadedPath: 'C:\\b.m4a' })),
        beginListeningForReply: vi.fn(),
        stopListeningForReply: vi.fn(),
        dispose: vi.fn()
      }
      engine.setChannel(channel)

      // 1) Enabling in manual mode starts standby background service, does NOT open AudioRecord, does NOT hold keepAwake.
      await engine.startInMode('manual')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(startRecorderMonitoring).toHaveBeenCalledTimes(0)
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      expect(startBackgroundCallService).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'standby' })
      )
      expect(onKeepAwakeChange).not.toHaveBeenCalledWith(true)

      // 2) Collapsed orb suppresses React re-render broadcasts on pure dB frames while capturing.
      engine.setUiMetersVisible(false)
      expect(setRecorderLevelProfile).toHaveBeenCalledWith(300, true)

      // 3) User taps Record / long-presses orb -> opens mic on demand with startImmediatelyCapturing & preRollMs: 0.
      engine.beginHoldToTalk()
      await vi.advanceTimersByTimeAsync(20)
      expect(startRecorderMonitoring).toHaveBeenCalledTimes(1)
      expect(startRecorderMonitoring).toHaveBeenLastCalledWith(
        expect.objectContaining({ preRollMs: 0, startImmediatelyCapturing: true })
      )
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      expect(onKeepAwakeChange).toHaveBeenLastCalledWith(true)

      const countBeforeMeters = snapshots.length
      engine.handleRecorderLevel({
        rmsDb: -22,
        voiceBandDb: -20,
        peakNorm: 0.25,
        isCapturing: true,
        captureDurationMs: 220,
        frameMs: 20
      })
      engine.handleRecorderLevel({
        rmsDb: -20,
        voiceBandDb: -18,
        peakNorm: 0.3,
        isCapturing: true,
        captureDurationMs: 440,
        frameMs: 20
      })
      expect(snapshots.length).toBe(countBeforeMeters)
      expect(engine.getSnapshot().captureDurationMs).toBe(440)

      // 4) Cancelling capture immediately releases AudioRecord and drops keepAwake.
      const stopsBeforeCancel = stopRecorder.mock.calls.length
      engine.cancelHoldToTalk()
      expect(stopRecorder.mock.calls.length).toBeGreaterThan(stopsBeforeCancel)
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      expect(onKeepAwakeChange).toHaveBeenLastCalledWith(false)

      // 5) Releasing to send also returns to zero-mic idle (no restart of AudioRecord).
      engine.beginHoldToTalk()
      await vi.advanceTimersByTimeAsync(20)
      expect(startRecorderMonitoring).toHaveBeenCalledTimes(2)
      engine.commitHoldToTalk()
      await vi.advanceTimersByTimeAsync(20)
      engine.handleTurnComplete('')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(startRecorderMonitoring).toHaveBeenCalledTimes(2)
      expect(engine.getSnapshot().recorderPhase).toBe('idle')

      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
