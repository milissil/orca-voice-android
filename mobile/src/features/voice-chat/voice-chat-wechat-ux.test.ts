import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionSubscribeEvent } from '../../../../src/shared/agent-session/agent-session-wire'
import {
  HOLD_TO_TALK_CANCEL_SLIDE_DP,
  HOLD_TO_TALK_MIN_DURATION_MS,
  HoldToTalkStateMachine
} from './audio/hold-to-talk-controller'
import {
  clampFloatingPoint,
  computeFloatingSafeBounds,
  decodeVoiceOverlayLayoutPrefs,
  DEFAULT_VOICE_OVERLAY_LAYOUT,
  encodeVoiceOverlayLayoutPrefs,
  FLOATING_EDGE_MARGIN_DP,
  formatCallElapsed,
  resolveClampedFloatingOverlayRect,
  snapFloatingToEdge
} from './components/floating-dock-geometry'
import {
  FLOATING_ORB_CANCEL_SLIDE_DP,
  FLOATING_ORB_LONG_PRESS_MS,
  FLOATING_ORB_MIN_RECORD_MS,
  FLOATING_ORB_MOVE_SLOP_DP,
  FloatingOrbGestureMachine
} from './components/floating-orb-gesture'
import {
  formatFriendlyVoiceError,
  SYSTEM_TTS_MISSING_FRIENDLY_TEXT
} from './diagnostics/voice-chat-diagnostics'
import { StructuredReplyTracker } from './session/structured-reply-tracker'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import {
  decodeVoiceChatSettings,
  DEFAULT_VOICE_CHAT_SETTINGS,
  formatSpeechRateLabel,
  mergeVoiceChatSettings,
  resolveVoiceSendCaptureMode,
  shouldShowHandsFreeVadSettings
} from './settings'
import {
  deriveEdgeTtsRelayUrlFromEndpointList,
  deriveEdgeTtsRelayUrlFromHostEndpoint,
  isEdgeTtsRelayExplicitlyDisabled,
  probeEdgeTtsRelayHealth,
  resolveEffectiveEdgeTtsRelayUrl,
  resolveMissingRelayHealthStatus
} from './tts/relay-edge-tts-provider'
import { cleanMarkdownForSpeech, StreamingSentenceSplitter } from './tts/speech-text-cleaner'
import { VoiceChatEngine, type VoiceChatRecorderDriver } from './voice-chat-engine'

describe('WeChat HoldToTalkStateMachine: press, slide-up cancel, short drop, release send', () => {
  it('handles pressStart, <400ms short discard, >=400ms send, >60dp slide-up cancel, and abort', () => {
    const ptt = new HoldToTalkStateMachine()
    expect(HOLD_TO_TALK_MIN_DURATION_MS).toBe(400)
    expect(HOLD_TO_TALK_CANCEL_SLIDE_DP).toBe(60)

    // 1. Short tap (<400ms) discards as too_short.
    expect(ptt.pressStart(1000)).toEqual({ phase: 'recording', elapsedMs: 0, cancelArmed: false })
    expect(ptt.release(1280)).toEqual({ kind: 'too_short', elapsedMs: 280 })
    expect(ptt.getState().phase).toBe('idle')

    // 2. Normal hold (>=400ms, slight finger jitter -20dp) sends cleanly.
    ptt.pressStart(2000)
    const slightMove = ptt.moveGesture(-20, 2600)
    expect(slightMove).toEqual({
      state: { phase: 'recording', elapsedMs: 600, cancelArmed: false },
      phaseChanged: false
    })
    expect(ptt.release(3250)).toEqual({ kind: 'send', elapsedMs: 1250 })

    // 3. Slide up past 60dp arms cancel, sliding back disarms, sliding up again + release cancels.
    ptt.pressStart(5000)
    const armed = ptt.moveGesture(-65, 5400)
    expect(armed).toEqual({
      state: { phase: 'cancelling', elapsedMs: 400, cancelArmed: true },
      phaseChanged: true
    })
    const disarmed = ptt.moveGesture(-15, 5600)
    expect(disarmed).toEqual({
      state: { phase: 'recording', elapsedMs: 600, cancelArmed: false },
      phaseChanged: true
    })
    ptt.moveGesture(-82, 5900)
    expect(ptt.release(6000)).toEqual({ kind: 'cancel' })

    // 4. OS gesture termination aborts cleanly.
    ptt.pressStart(7000)
    expect(ptt.abort()).toEqual({ kind: 'cancel' })
    expect(ptt.abort()).toEqual({ kind: 'noop' })
  })
})

describe('Floating dock geometry: safe bounds, left/right edge snap, layout persistence, and timer', () => {
  it('clamps to safe area above keyboard/composer, snaps to nearest edge, and round-trips prefs', () => {
    const bounds = computeFloatingSafeBounds({
      windowWidth: 400,
      windowHeight: 860,
      topBaseOffset: 100,
      insetBottom: 24,
      itemWidth: 48,
      itemHeight: 48,
      bottomReserve: 88
    })
    expect(bounds.minX).toBe(10)
    expect(bounds.maxX).toBe(342)
    expect(bounds.minY).toBe(100)
    expect(bounds.maxY).toBe(700)

    // Clamping out-of-bounds coordinates
    expect(clampFloatingPoint(-50, 20, bounds)).toEqual({ x: 10, y: 100 })
    expect(clampFloatingPoint(999, 999, bounds)).toEqual({ x: 342, y: 700 })

    // Nearest edge snapping (left half -> left edge; right half -> right edge)
    expect(snapFloatingToEdge(80, 250, bounds)).toEqual({
      edge: 'left',
      x: 10,
      y: 250,
      yOffset: 150
    })
    expect(snapFloatingToEdge(260, 420, bounds)).toEqual({
      edge: 'right',
      x: 342,
      y: 420,
      yOffset: 320
    })

    // Persistence encode/decode + corrupt fallback
    const encoded = encodeVoiceOverlayLayoutPrefs({
      pillEdge: 'left',
      pillYOffset: 185,
      cardYOffset: 110
    })
    expect(decodeVoiceOverlayLayoutPrefs(encoded)).toEqual({
      pillEdge: 'left',
      pillYOffset: 185,
      cardYOffset: 110
    })
    expect(decodeVoiceOverlayLayoutPrefs('{bad-json')).toEqual(DEFAULT_VOICE_OVERLAY_LAYOUT)

    expect(formatCallElapsed(42_500)).toBe('00:42')
    expect(formatCallElapsed(125_000)).toBe('02:05')
  })

  it('re-clamps right-docked narrow orb when expanding into a wide text capsule so right edge never overflows', () => {
    const windowWidth = 400
    const windowHeight = 860
    const margin = FLOATING_EDGE_MARGIN_DP

    // 1. Collapsed narrow 48dp orb docked on right edge.
    const collapsed = resolveClampedFloatingOverlayRect({
      edge: 'right',
      yOffset: 240,
      windowWidth,
      windowHeight,
      topBaseOffset: 100,
      insetBottom: 24,
      actualWidth: 48,
      actualHeight: 48
    })
    expect(collapsed.x).toBe(windowWidth - 48 - margin)
    expect(collapsed.x + 48).toBe(windowWidth - margin)

    // 2. Switching from 48dp orb to 276dp wide quick-menu capsule ("发语音 | 通话 | 设置"):
    //    must shift x leftward to 114 so the entire capsule fits cleanly inside [10, 390].
    const wideCapsuleWidth = 276
    const expanded = resolveClampedFloatingOverlayRect({
      edge: 'right',
      yOffset: 240,
      windowWidth,
      windowHeight,
      topBaseOffset: 100,
      insetBottom: 24,
      actualWidth: wideCapsuleWidth,
      actualHeight: 48
    })
    expect(expanded.x).toBe(windowWidth - wideCapsuleWidth - margin)
    expect(expanded.x).toBeGreaterThanOrEqual(margin)
    expect(expanded.x + wideCapsuleWidth).toBeLessThanOrEqual(windowWidth - margin)

    // 3. Narrow/rotated viewport & oversized persisted yOffset re-clamp strictly in bounds.
    const rotated = resolveClampedFloatingOverlayRect({
      edge: 'right',
      yOffset: 1200,
      windowWidth: 320,
      windowHeight: 540,
      topBaseOffset: 80,
      insetBottom: 20,
      actualWidth: 276,
      actualHeight: 52
    })
    expect(rotated.x).toBe(320 - 276 - margin)
    expect(rotated.x).toBeGreaterThanOrEqual(margin)
    expect(rotated.x + 276).toBeLessThanOrEqual(320 - margin)
    expect(rotated.y).toBe(rotated.bounds.maxY)
  })
})

describe('Speech cleaner, mode-aware settings, relay health probe, and friendly TTS errors', () => {
  it('strips Windows/POSIX paths, SHA-256/UUID hashes, URLs, and code blocks while keeping Chinese prose natural', () => {
    const raw = [
      '已把报告写入 C:\\Users\\demo\\AppData\\Roaming\\orca\\report.md 并同步到 /Users/demo/orca/mobile/app.json。',
      'C:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-attachments\\0b6f8a52-4a3e-4c4e-9a59-1d5d1f2b8c0a\\voice-123.m4a',
      'SHA-256: 851654BBF7807668034AB582FF9B4DD359EAD423ECA62A10FE6E74FF532446E4',
      '详情见 https://github.com/stablyai/orca/pull/94534，支持 免提/手动 切换。',
      '```ts\nconst secret = 123\n```',
      '| 选项 | 状态 |',
      '| --- | --- |',
      '| 语音 | 正常 |'
    ].join('\n')

    const spoken = cleanMarkdownForSpeech(raw)
    expect(spoken).not.toContain('C:\\Users')
    expect(spoken).not.toContain('/Users/demo/orca')
    expect(spoken).not.toContain('851654BBF7807668')
    expect(spoken).not.toContain('0b6f8a52-4a3e')
    expect(spoken).not.toContain('https://')
    expect(spoken).not.toContain('const secret')
    expect(spoken).toContain('文件')
    expect(spoken).toContain('相关链接')
    expect(spoken).toContain('免提/手动')
    expect(spoken).toContain('代码片段省略')
    expect(spoken).toContain('语音 正常')
  })

  it('hides hands-free VAD settings in ptt/manual modes, formats 1.0x cleanly, defaults auto-relay ON, and distinguishes unresolved auto from disabled', async () => {
    expect(shouldShowHandsFreeVadSettings('hands_free')).toBe(true)
    expect(shouldShowHandsFreeVadSettings('ptt')).toBe(false)
    expect(shouldShowHandsFreeVadSettings('manual')).toBe(false)

    // Regression: speech rate 1 must display as "1.0x", never "1.x".
    expect(formatSpeechRateLabel(0.85)).toBe('0.85x')
    expect(formatSpeechRateLabel(1)).toBe('1.0x')
    expect(formatSpeechRateLabel(1.15)).toBe('1.15x')
    expect(formatSpeechRateLabel(1.3)).toBe('1.3x')
    expect(formatSpeechRateLabel(1.5)).toBe('1.5x')

    // Regression: default captureMode is tap-to-record ('manual'), persists cleanly,
    // and tapping "发语音" must preserve 'manual' instead of overwriting it back to 'ptt'.
    expect(DEFAULT_VOICE_CHAT_SETTINGS.captureMode).toBe('manual')
    expect(decodeVoiceChatSettings(null).captureMode).toBe('manual')
    expect(decodeVoiceChatSettings(JSON.stringify({ captureMode: 'manual' })).captureMode).toBe(
      'manual'
    )
    expect(decodeVoiceChatSettings(JSON.stringify({ captureMode: 'ptt' })).captureMode).toBe('ptt')
    expect(resolveVoiceSendCaptureMode('manual')).toBe('manual')
    expect(resolveVoiceSendCaptureMode('hands_free')).toBe('manual')
    expect(resolveVoiceSendCaptureMode('ptt')).toBe('ptt')

    // Regression: default/migrated settings always keep LAN relay auto-derivation ON,
    // and unresolved auto IP must report unconfigured_auto rather than falsely claiming disabled.
    expect(DEFAULT_VOICE_CHAT_SETTINGS.ttsRelayUrl).toBe('')
    expect(decodeVoiceChatSettings(null).ttsRelayUrl).toBe('')
    expect(decodeVoiceChatSettings('{}').ttsRelayUrl).toBe('')
    expect(isEdgeTtsRelayExplicitlyDisabled(DEFAULT_VOICE_CHAT_SETTINGS.ttsRelayUrl)).toBe(false)
    expect(isEdgeTtsRelayExplicitlyDisabled('off')).toBe(true)
    expect(resolveMissingRelayHealthStatus('')).toEqual({
      state: 'unconfigured_auto',
      hostLabel: null
    })
    expect(resolveMissingRelayHealthStatus('off')).toEqual({
      state: 'disabled',
      hostLabel: null
    })
    expect(
      deriveEdgeTtsRelayUrlFromEndpointList([
        'ws://127.0.0.1:39123',
        'ws://169.254.12.3:39123',
        'ws://100.64.1.2:39123',
        'ws://192.168.1.100:39123'
      ])
    ).toBe('http://192.168.1.100:1235')
    expect(resolveEffectiveEdgeTtsRelayUrl('', 'http://192.168.1.100:1235')).toBe(
      'http://192.168.1.100:1235'
    )

    expect(
      formatFriendlyVoiceError('[系统TTS] system_tts_no_engine_installed (default:status=-1)')
    ).toBe(SYSTEM_TTS_MISSING_FRIENDLY_TEXT)
    expect(formatFriendlyVoiceError('[附件上传] timeout')).toBe('[附件上传] timeout')

    expect(await probeEdgeTtsRelayHealth(null)).toEqual({
      state: 'unconfigured_auto',
      hostLabel: null
    })

    const okFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, service: 'orca-edge-tts-relay' })
    })) as unknown as typeof fetch
    expect(await probeEdgeTtsRelayHealth('http://192.168.1.100:1235', okFetch)).toEqual({
      state: 'online',
      hostLabel: '192.168.1.100:1235'
    })

    const failFetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    expect(await probeEdgeTtsRelayHealth('http://192.168.1.100:1235', failFetch)).toEqual({
      state: 'offline',
      hostLabel: '192.168.1.100:1235',
      detail: 'ECONNREFUSED'
    })
  })
})

describe('VoiceChatEngine: call mute, PTT hold/cancel/send, audio focus loss, and failed-upload retry', () => {
  it('supports hardware mute, PTT barge-in/commit/cancel, audio focus recovery, and one-tap retry on send failure', async () => {
    vi.useFakeTimers()
    try {
      let busy = false
      const stopRecorderSpy = vi.fn()
      const startMonitoringSpy = vi.fn(async () => ({ started: true, sampleRate: 16_000 }))
      const beginCaptureSpy = vi.fn(() => ({ capturing: true }))
      const discardCaptureSpy = vi.fn(() => true)
      const finishCaptureSpy = vi.fn(async () => ({
        ok: true as const,
        path: '/cache/voice-ptt.m4a',
        uri: 'file:///cache/voice-ptt.m4a',
        fileName: 'voice-ptt.m4a',
        mimeType: 'audio/mp4',
        format: 'm4a' as const,
        bytes: 8_192,
        durationMs: 1_500
      }))
      const readBase64Spy = vi.fn(async () => ({
        ok: true as const,
        base64: 'AAAAIGZ0eXA=',
        bytes: 8
      }))

      const driver: VoiceChatRecorderDriver = {
        requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: true })),
        startRecorderMonitoring: startMonitoringSpy,
        beginRecorderCapture: beginCaptureSpy,
        discardRecorderCapture: discardCaptureSpy,
        finishRecorderCapture: finishCaptureSpy,
        stopRecorder: stopRecorderSpy,
        readAudioFileBase64: readBase64Spy,
        deleteRecordedAudioFile: vi.fn(() => true),
        cleanupAudioCache: vi.fn()
      }

      let failNextSend = true
      const sendAudioSpy = vi.fn(async () => {
        if (failNextSend) {
          return { ok: false, error: '[附件上传] network_blip' }
        }
        return { ok: true, uploadedPath: 'C:\\orca\\voice-ptt.m4a' }
      })
      const channel: VoiceChatSessionChannel = {
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: sendAudioSpy,
        beginListeningForReply: vi.fn(),
        stopListeningForReply: vi.fn(),
        dispose: vi.fn()
      }

      const engine = new VoiceChatEngine({
        isPlatformSupported: () => true,
        getNativeDriver: () => driver,
        getAppState: () => 'active',
        playbackQueue: {
          enqueue: () => {
            busy = true
          },
          stopAll: () => {
            busy = false
          },
          isBusy: () => busy,
          dispose: vi.fn()
        }
      })
      engine.setChannel(channel)

      // 1. Start in call mode -> toggleMute stops hardware recorder; unmute restarts monitoring.
      await engine.startInMode('hands_free')
      await vi.advanceTimersByTimeAsync(150)
      expect(engine.getSnapshot().callStartedAtMs).not.toBeNull()
      expect(startMonitoringSpy).toHaveBeenCalledTimes(1)

      engine.toggleMute()
      expect(engine.getSnapshot().muted).toBe(true)
      expect(stopRecorderSpy).toHaveBeenCalled()
      engine.toggleMute()
      expect(engine.getSnapshot().muted).toBe(false)
      await vi.advanceTimersByTimeAsync(150)
      expect(startMonitoringSpy).toHaveBeenCalledTimes(2)

      // 2. Switch to PTT mode -> releases idle mic immediately; hold -> cancel stops mic back to idle; hold -> commit fails upload -> retryLastFailedAudio succeeds!
      engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'ptt' })
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      expect(engine.beginHoldToTalk()).toBe(true)
      await vi.advanceTimersByTimeAsync(20)
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      engine.cancelHoldToTalk()
      expect(stopRecorderSpy).toHaveBeenCalled()
      expect(engine.getSnapshot().recorderPhase).toBe('idle')

      expect(engine.beginHoldToTalk()).toBe(true)
      await vi.advanceTimersByTimeAsync(20)
      engine.commitHoldToTalk()
      await vi.advanceTimersByTimeAsync(30)
      expect(sendAudioSpy).toHaveBeenCalledTimes(1)
      expect(engine.getSnapshot().canRetryLastAudio).toBe(true)
      expect(engine.getSnapshot().errorMessage).toContain('network_blip')

      failNextSend = false
      engine.retryLastFailedAudio()
      await vi.advanceTimersByTimeAsync(30)
      expect(sendAudioSpy).toHaveBeenCalledTimes(2)
      expect(engine.getSnapshot().canRetryLastAudio).toBe(false)
      expect(engine.getSnapshot().state).toBe('waiting_reply')

      // 3. Tap-to-record ('manual') flow: idle keeps mic OFF (zero battery drain), single tap starts and stays capturing
      //    through silence, cancel stops mic cleanly back to idle, and second tap commits & sends!
      engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'manual' })
      engine.interruptAndListen()
      await vi.advanceTimersByTimeAsync(220)
      expect(engine.getSnapshot().recorderPhase).toBe('idle')

      // Tap #1 (forceStartCapture): opens mic on demand and stays capturing through >2s of silence!
      engine.forceStartCapture()
      await vi.advanceTimersByTimeAsync(20)
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      for (let i = 0; i < 35; i++) {
        engine.handleRecorderLevel({
          rmsDb: -54,
          voiceBandDb: -54,
          voiceBandRatio: 0.1,
          zcr: 0.1,
          crestFactor: 2,
          peakNorm: 0.005,
          isCapturing: true,
          captureDurationMs: (i + 1) * 60,
          frameMs: 60
        })
      }
      // Must STILL be capturing after >2s of silence without auto-stopping or sending!
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      expect(sendAudioSpy).toHaveBeenCalledTimes(2)

      // Cancel mid-recording stops hardware mic immediately without uploading.
      engine.cancelCurrentUtterance()
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      expect(sendAudioSpy).toHaveBeenCalledTimes(2)

      // Tap #1 again -> stays capturing -> Tap #2 (finishCurrentUtterance) sends!
      engine.forceStartCapture()
      await vi.advanceTimersByTimeAsync(20)
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      engine.finishCurrentUtterance()
      await vi.advanceTimersByTimeAsync(30)
      expect(sendAudioSpy).toHaveBeenCalledTimes(3)
      expect(engine.getSnapshot().state).toBe('waiting_reply')

      // 4. Incoming call / audio focus loss gracefully stops playback & recorder, then recovers on active foreground in hands_free.
      engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'hands_free' })
      engine.interruptAndListen()
      await vi.advanceTimersByTimeAsync(220)
      const startsBeforeFocusLoss = startMonitoringSpy.mock.calls.length
      engine.handleAudioFocusLost('audiofocus_loss_transient')
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      engine.handleAppStateChange('active')
      await vi.advanceTimersByTimeAsync(450)
      expect(startMonitoringSpy).toHaveBeenCalledTimes(startsBeforeFocusLoss + 1)

      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('disambiguates floating orb 3-way gestures: short tap opens panel, long press quick-records, drag never triggers recording', () => {
    expect(FLOATING_ORB_MOVE_SLOP_DP).toBe(10)
    expect(FLOATING_ORB_LONG_PRESS_MS).toBeGreaterThanOrEqual(250)
    expect(FLOATING_ORB_LONG_PRESS_MS).toBeLessThanOrEqual(350)
    expect(FLOATING_ORB_CANCEL_SLIDE_DP).toBe(60)
    expect(FLOATING_ORB_MIN_RECORD_MS).toBe(400)

    const g = new FloatingOrbGestureMachine()

    // 1. Short tap (<280ms, small jitter <=10dp) -> expands/toggles panel (no recording!).
    g.pressDown()
    expect(g.move(4, -3, 1_050)).toEqual({ kind: 'noop' })
    expect(g.release(4, -3, 1_180)).toEqual({ kind: 'tap_toggle_panel' })
    expect(g.getPhase()).toBe('idle')

    // 2. Drag (>10dp before long-press fires) -> drags cleanly; late long-press timer is a noop (never records!).
    g.pressDown()
    expect(g.move(-18, 12, 2_050)).toEqual({ kind: 'drag_start', dx: -18, dy: 12 })
    expect(g.fireLongPressTimer(2_300)).toEqual({ kind: 'noop' })
    expect(g.move(-80, 65, 2_350)).toEqual({ kind: 'drag_move', dx: -80, dy: 65 })
    expect(g.release(-80, 65, 2_400)).toEqual({ kind: 'drag_end', dx: -80, dy: 65 })

    // 3. Long press (>=280ms within moveSlop) -> in-place quick hold-to-talk; release >=400ms commits & sends.
    g.pressDown()
    expect(g.move(2, 2, 3_100)).toEqual({ kind: 'noop' })
    expect(g.fireLongPressTimer(3_280)).toEqual({ kind: 'quick_hold_start' })
    expect(g.move(0, -20, 3_600)).toMatchObject({
      kind: 'quick_hold_move',
      phase: 'quick_recording',
      phaseChanged: false
    })
    expect(g.release(0, -20, 3_950)).toEqual({ kind: 'quick_hold_commit', elapsedMs: 670 })

    // 4. Long press + slide up >60dp -> quick_cancelling -> release cancels without sending.
    g.pressDown()
    expect(g.fireLongPressTimer(4_280)).toEqual({ kind: 'quick_hold_start' })
    expect(g.move(0, -68, 4_550)).toEqual({
      kind: 'quick_hold_move',
      phase: 'quick_cancelling',
      phaseChanged: true,
      elapsedMs: 270
    })
    expect(g.release(0, -68, 4_800)).toEqual({ kind: 'quick_hold_cancel' })

    // 5. Long press released too soon (<400ms after recording started) -> quick_hold_too_short.
    g.pressDown()
    expect(g.fireLongPressTimer(5_280)).toEqual({ kind: 'quick_hold_start' })
    expect(g.release(0, 0, 5_520)).toEqual({ kind: 'quick_hold_too_short', elapsedMs: 240 })
  })

  it('auto-speaks new AI replies while collapsed in orb, auto-interrupts playback on orb long-press, and supports OFF-mode message play', async () => {
    vi.useFakeTimers()
    try {
      let busy = false
      const enqueued: string[][] = []
      const stopAllSpy = vi.fn(() => {
        busy = false
      })
      const stopListeningSpy = vi.fn()
      const sendAudioSpy = vi.fn(async () => ({
        ok: true,
        uploadedPath: 'C:\\orca\\quick-orb.m4a'
      }))

      const driver = {
        requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: true })),
        startRecorderMonitoring: vi.fn(async () => ({ started: true, sampleRate: 16_000 })),
        beginRecorderCapture: vi.fn(() => ({ capturing: true })),
        discardRecorderCapture: vi.fn(() => true),
        finishRecorderCapture: vi.fn(async () => ({
          ok: true as const,
          path: '/cache/quick-orb.m4a',
          uri: 'file:///cache/quick-orb.m4a',
          fileName: 'quick-orb.m4a',
          mimeType: 'audio/mp4',
          format: 'm4a' as const,
          bytes: 8_192,
          durationMs: 1_100
        })),
        stopRecorder: vi.fn(),
        readAudioFileBase64: vi.fn(async () => ({
          ok: true as const,
          base64: 'AAAAIGZ0eXA=',
          bytes: 8
        })),
        deleteRecordedAudioFile: vi.fn(() => true),
        cleanupAudioCache: vi.fn()
      } satisfies VoiceChatRecorderDriver

      const engine = new VoiceChatEngine({
        isPlatformSupported: () => true,
        getNativeDriver: () => driver,
        getAppState: () => 'active',
        playbackQueue: {
          enqueue: (sentences) => {
            busy = true
            enqueued.push([...sentences])
          },
          stopAll: stopAllSpy,
          isBusy: () => busy,
          dispose: vi.fn()
        }
      })

      // 1. Long-press message "播放语音" works even when voice chat is OFF, toggles stop, and flags .m4a audio refs.
      expect(engine.getSnapshot().enabled).toBe(false)
      engine.handleWebMessageSpeakRequest({
        messageId: 'msg-99',
        text: '测试长按播放，路径 C:\\Users\\demo\\a.md 不应朗读。',
        isAudioRef: false
      })
      expect(engine.getSnapshot().speakingMessageId).toBe('msg-99')
      expect(enqueued).toHaveLength(1)
      expect(enqueued[0]!.join('')).not.toContain('C:\\Users')

      engine.handleWebMessageSpeakRequest({
        messageId: 'msg-99',
        text: '测试长按播放',
        isAudioRef: false
      })
      expect(stopAllSpy).toHaveBeenCalled()
      expect(engine.getSnapshot().speakingMessageId).toBeNull()

      engine.handleWebMessageSpeakRequest({
        messageId: 'msg-audio-1',
        text: '听原声 · 12.3s · 72 KB：\nC:\\Users\\demo\\voice-123.m4a',
        isAudioRef: true
      })
      expect(enqueued).toHaveLength(1)
      expect(engine.getSnapshot().messageSpeakNotice).toContain('.m4a')

      // 2. Wire real StructuredReplyTracker into channel; simulate collapsed orb (no panel open!).
      const tracker = new StructuredReplyTracker({
        onAssistantText: (text) => engine.handleAssistantText(text),
        onTurnComplete: (text) => engine.handleTurnComplete(text)
      })
      const channel: VoiceChatSessionChannel = {
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: sendAudioSpy,
        beginListeningForReply: () => tracker.beginListening(),
        stopListeningForReply: () => {
          stopListeningSpy()
          tracker.stopListening()
        },
        dispose: vi.fn()
      }
      engine.setChannel(channel)

      // Initial snapshot carries historical message -> must NEVER be spoken.
      tracker.applyEvent({
        type: 'snapshot',
        sessionId: 'sess-orb',
        fence: 1,
        page: {
          sessionId: 'sess-orb',
          epoch: 'ep-1',
          direction: 'tail',
          items: [
            {
              itemId: 'old-hist',
              revision: 1,
              sequence: 1,
              observedAt: 1_000,
              body: {
                kind: 'message',
                role: 'assistant',
                state: 'completed',
                blocks: [{ type: 'text', text: '旧的历史消息' }]
              }
            }
          ],
          removedItemIds: [],
          submissions: [],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'ep-1', sequence: 1 } },
          hasOlder: false,
          hasNewer: false,
          latestTurn: {
            itemId: 'turn-hist',
            observedAt: 1_000,
            turn: { turnId: 'turn-hist', state: 'completed' }
          }
        }
      } satisfies AgentSessionSubscribeEvent)

      // Activate via long-pressing collapsed orb -> starts capturing immediately without changing captureMode ('manual').
      const holdPromise = engine.beginQuickOrbHold()
      await vi.advanceTimersByTimeAsync(20)
      await holdPromise
      expect(engine.getSnapshot().enabled).toBe(true)
      expect(engine.getSettings().captureMode).toBe('manual')
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')

      engine.commitQuickOrbHold()
      await vi.advanceTimersByTimeAsync(30)
      expect(sendAudioSpy).toHaveBeenCalledTimes(1)
      expect(engine.getSnapshot().state).toBe('waiting_reply')

      // New AI reply arrives while panel is still collapsed -> auto-speaks aloud!
      tracker.applyEvent({
        type: 'batch',
        sessionId: 'sess-orb',
        fence: 2,
        latestTurn: {
          itemId: 'turn-reply-1',
          observedAt: Date.now(),
          turn: { turnId: 'turn-reply-1', state: 'completed' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 2 },
          removedItemIds: [],
          submissions: [],
          items: [
            {
              itemId: 'reply-1',
              revision: 1,
              sequence: 2,
              observedAt: Date.now(),
              body: {
                kind: 'message',
                role: 'assistant',
                state: 'completed',
                blocks: [{ type: 'text', text: '老板收到，我直接在悬浮球收起态为你播报。' }]
              }
            }
          ]
        }
      } satisfies AgentSessionSubscribeEvent)
      expect(engine.getSnapshot().state).toBe('speaking')
      expect(enqueued).toHaveLength(2)
      expect(enqueued[1]!.join('')).toContain('悬浮球收起态为你播报')

      // Finish turn 1 playback -> orb stays collapsed & enabled; a brand-new passive AI reply arrives -> STILL auto-speaks!
      busy = false
      engine.handlePlaybackIdle()
      await vi.advanceTimersByTimeAsync(900)
      expect(engine.getSnapshot().state).toBe('listening')

      tracker.applyEvent({
        type: 'batch',
        sessionId: 'sess-orb',
        fence: 3,
        latestTurn: {
          itemId: 'turn-reply-2',
          observedAt: Date.now(),
          turn: { turnId: 'turn-reply-2', state: 'running' }
        },
        batch: {
          cursor: { epoch: 'ep-1', sequence: 3 },
          removedItemIds: [],
          submissions: [],
          items: [
            {
              itemId: 'reply-2',
              revision: 1,
              sequence: 3,
              observedAt: Date.now(),
              body: {
                kind: 'message',
                role: 'assistant',
                state: 'running',
                blocks: [{ type: 'text', text: '这是一条主动推送的新回复。' }]
              }
            }
          ]
        }
      } satisfies AgentSessionSubscribeEvent)
      expect(engine.getSnapshot().state).toBe('speaking')
      expect(enqueued).toHaveLength(3)

      // Long-pressing collapsed orb while AI is speaking MUST auto-interrupt playback and start capturing!
      const stopCountBefore = stopAllSpy.mock.calls.length
      const bargePromise = engine.beginQuickOrbHold()
      await vi.advanceTimersByTimeAsync(20)
      await bargePromise
      expect(stopAllSpy.mock.calls.length).toBeGreaterThan(stopCountBefore)
      expect(stopListeningSpy).toHaveBeenCalled()
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')

      engine.cancelQuickOrbHold()
      expect(engine.getSnapshot().recorderPhase).toBe('idle')

      tracker.dispose()
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('guards blind-audit P0/P1 regressions: preferredSendMode, monitoringActive, channel-switch clear, per-sentence error no-echo, focus-paused mute, collapsed error notice, relay normalization, and bracket/path cleaner', async () => {
    vi.useFakeTimers()
    try {
      // BUG-01: selecting 'ptt' -> entering 'hands_free' call -> returning to send keeps 'ptt'.
      const pttPicked = mergeVoiceChatSettings(DEFAULT_VOICE_CHAT_SETTINGS, { captureMode: 'ptt' })
      expect(pttPicked.preferredSendMode).toBe('ptt')
      const inCall = mergeVoiceChatSettings(pttPicked, { captureMode: 'hands_free' })
      expect(inCall.preferredSendMode).toBe('ptt')
      expect(resolveVoiceSendCaptureMode(inCall)).toBe('ptt')
      const persisted = decodeVoiceChatSettings(JSON.stringify(inCall))
      expect(persisted.preferredSendMode).toBe('ptt')

      // BUG-06 & BUG-22: relay URL normalization appends :1235, strips /health, rejects public relay domain.
      expect(resolveEffectiveEdgeTtsRelayUrl('192.168.1.100', null)).toBe(
        'http://192.168.1.100:1235'
      )
      expect(resolveEffectiveEdgeTtsRelayUrl('http://192.168.1.100:1235/health', null)).toBe(
        'http://192.168.1.100:1235'
      )
      expect(deriveEdgeTtsRelayUrlFromHostEndpoint('wss://relay.orca.app/host')).toBeNull()

      // BUG-19: [1] / [P0] never stall streaming; forward-slash & relative paths stripped cleanly.
      const splitter = new StreamingSentenceSplitter()
      expect(splitter.pushFullText('结论[1]已经完成，请查看。下一句继续')).toEqual([
        '结论[1]已经完成，请查看。'
      ])
      const cleanedPaths = cleanMarkdownForSpeech(
        '修改了 C:/Users/demo/orca/settings.ts 和 mobile/src/features/voice-chat/settings.ts#L10-L20。'
      )
      expect(cleanedPaths).not.toContain('C:/Users')
      expect(cleanedPaths).not.toContain('mobile/src/features')

      // BUG-02, BUG-07, BUG-08, BUG-09, BUG-10 on VoiceChatEngine:
      let resolveMonitor!: (res: { started: boolean; sampleRate: number }) => void
      const startMonitoringSpy = vi.fn(
        () =>
          new Promise<{ started: boolean; sampleRate: number }>((resolve) => {
            resolveMonitor = resolve
          })
      )
      const beginCaptureSpy = vi.fn(() => ({ capturing: true }))
      let busy = false
      const enqueued: string[][] = []
      const driver = {
        requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: true })),
        startRecorderMonitoring: startMonitoringSpy,
        beginRecorderCapture: beginCaptureSpy,
        discardRecorderCapture: vi.fn(() => true),
        finishRecorderCapture: vi.fn(async () => ({
          ok: true as const,
          path: '/cache/a.m4a',
          uri: 'file:///cache/a.m4a',
          fileName: 'a.m4a',
          mimeType: 'audio/mp4',
          format: 'm4a' as const,
          bytes: 4096,
          durationMs: 900
        })),
        stopRecorder: vi.fn(),
        readAudioFileBase64: vi.fn(async () => ({ ok: true as const, base64: 'AAAA', bytes: 3 })),
        deleteRecordedAudioFile: vi.fn(() => true),
        cleanupAudioCache: vi.fn()
      } satisfies VoiceChatRecorderDriver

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

      // BUG-10: collapsed mode long-press TTS failure surfaces in messageSpeakNotice!
      engine.handleWebMessageSpeakRequest({ messageId: 'm1', text: '测试播报', isAudioRef: false })
      engine.handlePlaybackError('[中转 192.168.1.100:1235] timeout')
      expect(engine.getSnapshot().messageSpeakNotice).toContain('192.168.1.100:1235')
      busy = false
      engine.handlePlaybackIdle()

      const sendFailA = vi.fn(async () => ({ ok: false, error: '[附件上传] timeout' }))
      const sendB = vi.fn(async () => ({ ok: true, uploadedPath: 'C:\\b.m4a' }))
      const channelA: VoiceChatSessionChannel = {
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: sendFailA,
        beginListeningForReply: vi.fn(),
        stopListeningForReply: vi.fn(),
        dispose: vi.fn()
      }
      const channelB: VoiceChatSessionChannel = {
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: sendB,
        beginListeningForReply: vi.fn(),
        stopListeningForReply: vi.fn(),
        dispose: vi.fn()
      }
      engine.setChannel(channelA)

      // BUG-02: forceStartCapture while startRecorderMonitoring is still awaiting does NOT fire beginCapture prematurely.
      await engine.startInMode('manual')
      await vi.advanceTimersByTimeAsync(150)
      // Zero-mic idle in manual mode: AudioRecord has NOT opened yet.
      expect(startMonitoringSpy).toHaveBeenCalledTimes(0)
      engine.forceStartCapture()
      expect(startMonitoringSpy).toHaveBeenCalledTimes(1)
      expect(beginCaptureSpy).toHaveBeenCalledTimes(0)
      resolveMonitor({ started: true, sampleRate: 16_000 })
      await vi.advanceTimersByTimeAsync(10)
      expect(beginCaptureSpy).toHaveBeenCalledTimes(1)
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')

      // Fail send on channelA -> cached retry audio exists -> switch to channelB -> MUST clear retry & never send A to B!
      engine.finishCurrentUtterance()
      await vi.advanceTimersByTimeAsync(20)
      expect(engine.getSnapshot().canRetryLastAudio).toBe(true)
      engine.setChannel(channelB)
      expect(engine.getSnapshot().canRetryLastAudio).toBe(false)
      engine.retryLastFailedAudio()
      expect(sendB).not.toHaveBeenCalled()

      // BUG-08: per-sentence playback error while queue is still busy MUST NOT restart mic early!
      const startsBeforePlay = startMonitoringSpy.mock.calls.length
      engine.handleTurnComplete('第一句失败。第二句正常播报。')
      expect(busy).toBe(true)
      engine.handlePlaybackError('[EdgeTTS] sentence1_timeout')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(startMonitoringSpy.mock.calls.length).toBe(startsBeforePlay)

      // BUG-09: while audioFocusPaused !== 'none', incoming reply updates lastReplyText ONLY and NEVER enqueues TTS.
      busy = false
      engine.handlePlaybackIdle()
      engine.handleAudioFocusChange({ state: 'loss', reason: 'audiofocus_loss' })
      const enqueuedBeforeFocusLoss = enqueued.length
      engine.handleTurnComplete('来电期间不应外放的回复。')
      expect(enqueued.length).toBe(enqueuedBeforeFocusLoss)
      expect(engine.getSnapshot().lastReplyText).toBe('来电期间不应外放的回复。')

      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
