import { describe, expect, it, vi } from 'vitest'
import type { BackgroundCallPermissionsStatus } from '../../../modules/orca-voice-chat/src/index'
import type { ConnectionState } from '../../transport/connection/connection-state'
import {
  isAppInBackground,
  recordSocketDeadlineAppState
} from '../../transport/connection/socket-deadline-clock'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import {
  computeSystemBubbleBounds,
  deriveFloatingBubblePhase,
  evaluateBackgroundCallReadiness,
  snapSystemBubbleToEdge
} from './components/floating-dock-geometry'
import { BackgroundRpcKeepaliveController } from './session/voice-chat-background-keepalive'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import { decodeVoiceChatSettings, DEFAULT_VOICE_CHAT_SETTINGS } from './settings'
import { VoiceChatEngine, type VoiceChatRecorderDriver } from './voice-chat-engine'

function createBackgroundTestHarness(initialPerms: BackgroundCallPermissionsStatus) {
  let appState: 'active' | 'background' = 'active'
  let perms = { ...initialPerms }
  let busy = false

  const startMonitoringSpy = vi.fn(async () => ({ started: true, sampleRate: 16_000 }))
  const stopRecorderSpy = vi.fn()
  const beginCaptureSpy = vi.fn(() => ({ capturing: true }))
  const finishCaptureSpy = vi.fn(async () => ({
    ok: true as const,
    path: '/cache/voice-bg.m4a',
    uri: 'file:///cache/voice-bg.m4a',
    fileName: 'voice-bg.m4a',
    mimeType: 'audio/mp4',
    format: 'm4a' as const,
    bytes: 12_288,
    durationMs: 1_800
  }))
  const startBgServiceSpy = vi.fn(async () => ({
    started: true,
    overlayGranted: perms.overlayGranted,
    error: null
  }))
  const updateBgServiceSpy = vi.fn()
  const setAppBgSpy = vi.fn()
  const setLevelProfileSpy = vi.fn()
  const stopBgServiceSpy = vi.fn()
  const reacquireFocusSpy = vi.fn(() => true)
  const bgActiveChangeSpy = vi.fn()
  const keepAwakeSpy = vi.fn()

  const driver: VoiceChatRecorderDriver = {
    requestMicrophonePermissionAsync: vi.fn(async () => ({ granted: perms.recordAudioGranted })),
    getBackgroundCallPermissionsAsync: vi.fn(async () => ({ ...perms })),
    startBackgroundCallService: startBgServiceSpy,
    updateBackgroundCallService: updateBgServiceSpy,
    setAppBackgrounded: setAppBgSpy,
    setRecorderLevelProfile: setLevelProfileSpy,
    stopBackgroundCallService: stopBgServiceSpy,
    reacquireCallAudioFocus: reacquireFocusSpy,
    startRecorderMonitoring: startMonitoringSpy,
    beginRecorderCapture: beginCaptureSpy,
    discardRecorderCapture: vi.fn(() => true),
    finishRecorderCapture: finishCaptureSpy,
    stopRecorder: stopRecorderSpy,
    readAudioFileBase64: vi.fn(async () => ({
      ok: true as const,
      base64: 'AAAAIGZ0eXA=',
      bytes: 8
    })),
    deleteRecordedAudioFile: vi.fn(() => true),
    cleanupAudioCache: vi.fn()
  }

  const sendAudioSpy = vi.fn(async () => ({
    ok: true,
    uploadedPath: 'C:\\orca\\voice-bg.m4a'
  }))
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
    getAppState: () => appState,
    onKeepAwakeChange: keepAwakeSpy,
    onBackgroundCallActiveChange: bgActiveChangeSpy,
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

  return {
    engine,
    driver,
    channel,
    setAppState: (next: 'active' | 'background') => {
      appState = next
    },
    setPerms: (next: Partial<BackgroundCallPermissionsStatus>) => {
      perms = { ...perms, ...next }
    },
    finishPlayback: () => {
      busy = false
      engine.handlePlaybackIdle()
    },
    spies: {
      startMonitoringSpy,
      stopRecorderSpy,
      startBgServiceSpy,
      updateBgServiceSpy,
      setAppBgSpy,
      setLevelProfileSpy,
      stopBgServiceSpy,
      reacquireFocusSpy,
      bgActiveChangeSpy,
      keepAwakeSpy,
      sendAudioSpy
    }
  }
}

describe('Background floating voice call: continuous background recording/upload/TTS & hangup teardown', () => {
  it('keeps recording, uploading, reply TTS, and re-listening active across AppState=background and tears down cleanly on hangup', async () => {
    vi.useFakeTimers()
    try {
      const h = createBackgroundTestHarness({
        recordAudioGranted: true,
        overlayGranted: true,
        notificationsGranted: true,
        batteryOptimizationIgnored: true,
        androidApiLevel: 35
      })

      await h.engine.startInMode('hands_free')
      await vi.advanceTimersByTimeAsync(150)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)
      expect(h.spies.startBgServiceSpy).toHaveBeenCalledTimes(1)
      expect(h.spies.bgActiveChangeSpy).toHaveBeenLastCalledWith(true)
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(1)

      // Switch to WeChat / Home screen: MUST NOT stop recorder or cancel active call.
      h.setAppState('background')
      h.engine.handleAppStateChange('background')
      expect(h.spies.stopRecorderSpy).not.toHaveBeenCalled()
      expect(h.engine.getSnapshot().recorderPhase).toBe('armed')

      // Complete an entire voice turn + reply + TTS playback + post-playback re-listen WHILE STILL IN BACKGROUND.
      h.engine.forceStartCapture()
      expect(h.engine.getSnapshot().recorderPhase).toBe('capturing')
      h.engine.finishCurrentUtterance()
      await vi.advanceTimersByTimeAsync(30)
      expect(h.spies.sendAudioSpy).toHaveBeenCalledTimes(1)
      expect(h.engine.getSnapshot().state).toBe('waiting_reply')

      h.engine.handleTurnComplete('收到，我在后台也听得很清楚。')
      expect(h.engine.getSnapshot().state).toBe('speaking')
      h.finishPlayback()
      await vi.advanceTimersByTimeAsync(900)
      // Must re-arm microphone directly in background without waiting for foreground!
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(2)
      expect(h.engine.getSnapshot().recorderPhase).toBe('armed')

      // Tap red "挂断" on native floating bubble -> stops recorder, service, keepalive, and resets state.
      h.engine.handleFloatingBubbleAction('hangup')
      expect(h.engine.getSnapshot().enabled).toBe(false)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(false)
      expect(h.spies.stopBgServiceSpy).toHaveBeenCalledTimes(1)
      expect(h.spies.bgActiveChangeSpy).toHaveBeenLastCalledWith(false)

      h.engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('guards missing overlay/notification permissions without crashing and activates service once granted', async () => {
    vi.useFakeTimers()
    try {
      expect(
        evaluateBackgroundCallReadiness({
          recordAudioGranted: false,
          overlayGranted: false,
          notificationsGranted: false,
          batteryOptimizationIgnored: false,
          androidApiLevel: 34
        })
      ).toMatchObject({ ready: false, missing: 'record_audio' })

      expect(
        evaluateBackgroundCallReadiness({
          recordAudioGranted: true,
          overlayGranted: false,
          notificationsGranted: false,
          batteryOptimizationIgnored: false,
          androidApiLevel: 34
        })
      ).toMatchObject({ ready: false, missing: 'overlay' })

      const notifWarn = evaluateBackgroundCallReadiness({
        recordAudioGranted: true,
        overlayGranted: true,
        notificationsGranted: false,
        batteryOptimizationIgnored: false,
        androidApiLevel: 34
      })
      expect(notifWarn.ready).toBe(true)
      if (notifWarn.ready) {
        expect(notifWarn.warning).toContain('通知权限')
      }

      const h = createBackgroundTestHarness({
        recordAudioGranted: true,
        overlayGranted: false,
        notificationsGranted: false,
        batteryOptimizationIgnored: false,
        androidApiLevel: 34
      })

      // BUG-04: missing overlay permission still starts notification-backed foreground service (`showOverlay: false`).
      await h.engine.startInMode('hands_free')
      await vi.advanceTimersByTimeAsync(150)
      expect(h.engine.getSnapshot().enabled).toBe(true)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)
      expect(h.spies.startBgServiceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ showOverlay: false })
      )

      // If service stops unexpectedly with error, engine recovers cleanly and pauses recorder on background.
      h.engine.handleBackgroundServiceState({
        running: false,
        overlayVisible: false,
        error: 'start_foreground_denied'
      })
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(false)
      expect(h.engine.getSnapshot().errorMessage).toContain('start_foreground_denied')

      h.setAppState('background')
      h.engine.handleAppStateChange('background')
      expect(h.spies.stopRecorderSpy).toHaveBeenCalledTimes(1)

      // User grants overlay permission in Android settings and returns to Orca -> service reactivates automatically!
      h.setPerms({ overlayGranted: true })
      h.setAppState('active')
      h.engine.handleAppStateChange('active')
      await vi.advanceTimersByTimeAsync(50)
      expect(h.spies.startBgServiceSpy).toHaveBeenCalledTimes(2)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)

      h.engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps desktop floating service alive in manual/ptt standby with zero idle AudioRecord/keepAwake, supports background quick-hold + auto-TTS, and suppresses collapsed dB re-renders', async () => {
    vi.useFakeTimers()
    try {
      const h = createBackgroundTestHarness({
        recordAudioGranted: true,
        overlayGranted: true,
        notificationsGranted: true,
        batteryOptimizationIgnored: true,
        androidApiLevel: 36
      })

      // 1. Start in manual (voice-send) mode -> starts background floating service in 'standby' mode,
      //    while keeping hardware AudioRecord and keepAwake completely OFF!
      await h.engine.startInMode('manual')
      await vi.advanceTimersByTimeAsync(300)
      expect(h.engine.getSnapshot().enabled).toBe(true)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)
      expect(h.engine.getSnapshot().recorderPhase).toBe('idle')
      expect(h.spies.startBgServiceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'standby', phase: 'standby' })
      )
      expect(h.spies.startMonitoringSpy).not.toHaveBeenCalled()
      expect(h.spies.keepAwakeSpy).not.toHaveBeenCalledWith(true)

      // 2. Switch to desktop/WeChat: notifies native setAppBackgrounded(true), keeps standby alive,
      //    auto-speaks incoming AI replies, and allows long-pressing the desktop bubble to record & release!
      h.setAppState('background')
      h.engine.handleAppStateChange('background')
      expect(h.spies.setAppBgSpy).toHaveBeenCalledWith(true)
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)

      // New AI reply arrives in background standby -> auto-speaks aloud, then returns to zero-mic standby!
      h.engine.handleTurnComplete('发语音待命态下切桌面也正常自动播报。')
      expect(h.engine.getSnapshot().state).toBe('speaking')
      h.finishPlayback()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(h.engine.getSnapshot().state).toBe('listening')
      expect(h.engine.getSnapshot().recorderPhase).toBe('idle')
      expect(h.spies.startMonitoringSpy).not.toHaveBeenCalled()

      // Long-press desktop floating bubble -> opens mic on demand -> release commits & immediately returns to zero-mic standby!
      h.engine.handleFloatingBubbleAction('quick_hold_start')
      await vi.advanceTimersByTimeAsync(20)
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(1)
      expect(h.engine.getSnapshot().recorderPhase).toBe('capturing')
      h.engine.handleFloatingBubbleAction('quick_hold_commit')
      await vi.advanceTimersByTimeAsync(30)
      expect(h.spies.sendAudioSpy).toHaveBeenCalledTimes(1)
      expect(h.engine.getSnapshot().state).toBe('waiting_reply')

      // Switch to hands_free -> updates service to 'call' mode and opens continuous VAD;
      // switch back to manual -> keeps service alive in 'standby' mode and immediately stops AudioRecord!
      h.setAppState('active')
      h.engine.handleAppStateChange('active')
      h.engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'hands_free' })
      expect(h.spies.updateBgServiceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'call' })
      )
      h.engine.interruptAndListen()
      await vi.advanceTimersByTimeAsync(220)
      expect(h.engine.getSnapshot().recorderPhase).toBe('armed')

      // Suppress pure dB meter React listener calls when UI meters are hidden (collapsed/background).
      const listener = vi.fn()
      h.engine.setOnSnapshot(listener)
      h.engine.setUiMetersVisible(false)
      h.engine.handleRecorderLevel({
        rmsDb: -50,
        voiceBandDb: -51,
        voiceBandRatio: 0.2,
        zcr: 0.1,
        crestFactor: 2,
        peakNorm: 0.01,
        isCapturing: false,
        captureDurationMs: 0,
        frameMs: 140
      })
      expect(listener).not.toHaveBeenCalled()
      h.engine.setOnSnapshot(null)

      const stopCallsBeforeSwitch = h.spies.stopRecorderSpy.mock.calls.length
      h.engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'manual' })
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(true)
      expect(h.engine.getSnapshot().recorderPhase).toBe('idle')
      expect(h.spies.stopRecorderSpy.mock.calls.length).toBeGreaterThan(stopCallsBeforeSwitch)
      expect(h.spies.updateBgServiceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'standby' })
      )

      // Android 14+ readiness check in standby mode & surfacing native FGS error cleanly.
      expect(
        evaluateBackgroundCallReadiness(
          {
            recordAudioGranted: false,
            overlayGranted: true,
            notificationsGranted: true,
            batteryOptimizationIgnored: true,
            androidApiLevel: 35
          },
          'standby'
        )
      ).toMatchObject({ ready: false, missing: 'record_audio' })

      expect(
        deriveFloatingBubblePhase({
          state: 'listening',
          recorderPhase: 'idle',
          muted: false,
          audioFocusPaused: 'none',
          connected: true,
          captureMode: 'manual'
        })
      ).toBe('standby')

      h.engine.handleBackgroundServiceState({
        running: false,
        overlayVisible: false,
        error: 'SecurityException: fgs_blocked'
      })
      expect(h.engine.getSnapshot().backgroundCallActive).toBe(false)
      expect(h.engine.getSnapshot().errorMessage).toContain('SecurityException: fgs_blocked')

      h.engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Audio focus loss/gain state machine, system bubble geometry, and settings persistence', () => {
  it('auto-resumes after transient focus loss (phone call) but waits for user tap after permanent loss (Douyin)', async () => {
    vi.useFakeTimers()
    try {
      const h = createBackgroundTestHarness({
        recordAudioGranted: true,
        overlayGranted: true,
        notificationsGranted: true,
        batteryOptimizationIgnored: true,
        androidApiLevel: 35
      })

      await h.engine.startInMode('hands_free')
      await vi.advanceTimersByTimeAsync(150)
      h.setAppState('background')
      h.engine.handleAppStateChange('background')
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(1)

      // 1. Incoming phone call -> AUDIOFOCUS_LOSS_TRANSIENT -> amber paused; AUDIOFOCUS_GAIN -> auto-resumes in background!
      h.engine.handleAudioFocusChange({
        state: 'loss_transient',
        reason: 'audiofocus_loss_transient'
      })
      expect(h.engine.getSnapshot().audioFocusPaused).toBe('transient')
      expect(h.engine.getSnapshot().recorderPhase).toBe('idle')

      h.engine.handleAudioFocusChange({ state: 'gain', reason: 'audiofocus_gain' })
      expect(h.engine.getSnapshot().audioFocusPaused).toBe('none')
      await vi.advanceTimersByTimeAsync(400)
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(2)

      // 2. Douyin video -> AUDIOFOCUS_LOSS (permanent) -> stays paused even if a stray gain arrives, until user taps resume!
      h.engine.handleAudioFocusChange({ state: 'loss', reason: 'audiofocus_loss' })
      expect(h.engine.getSnapshot().audioFocusPaused).toBe('permanent')

      h.engine.handleAudioFocusChange({ state: 'gain', reason: 'audiofocus_gain' })
      await vi.advanceTimersByTimeAsync(400)
      expect(h.engine.getSnapshot().audioFocusPaused).toBe('permanent')
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(2)

      h.engine.handleFloatingBubbleAction('resume_focus')
      expect(h.engine.getSnapshot().audioFocusPaused).toBe('none')
      expect(h.spies.reacquireFocusSpy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(h.spies.startMonitoringSpy).toHaveBeenCalledTimes(3)

      h.engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clamps system bubble inside status/nav bar bounds, snaps left/right with yRatio, derives phases, and decodes bg setting', () => {
    const bounds = computeSystemBubbleBounds({
      screenWidth: 412,
      screenHeight: 915,
      statusBarHeight: 36,
      navBarHeight: 48,
      bubbleSize: 58
    })
    expect(bounds.minX).toBe(10)
    expect(bounds.maxX).toBe(344)
    expect(bounds.minY).toBe(48)
    expect(bounds.maxY).toBe(785)

    const leftSnap = snapSystemBubbleToEdge(-40, 10, bounds)
    expect(leftSnap).toEqual({ edge: 'left', x: 10, y: 48, yRatio: 0 })

    const rightSnap = snapSystemBubbleToEdge(390, 999, bounds)
    expect(rightSnap).toEqual({ edge: 'right', x: 344, y: 785, yRatio: 1 })

    expect(
      deriveFloatingBubblePhase({
        state: 'listening',
        recorderPhase: 'armed',
        muted: false,
        audioFocusPaused: 'permanent',
        connected: true
      })
    ).toBe('focus_paused')
    expect(
      deriveFloatingBubblePhase({
        state: 'listening',
        recorderPhase: 'armed',
        muted: false,
        audioFocusPaused: 'none',
        connected: false
      })
    ).toBe('disconnected')
    expect(
      deriveFloatingBubblePhase({
        state: 'speaking',
        recorderPhase: 'idle',
        muted: false,
        audioFocusPaused: 'none',
        connected: true
      })
    ).toBe('speaking')

    expect(DEFAULT_VOICE_CHAT_SETTINGS.backgroundFloatingCallEnabled).toBe(true)
    expect(
      decodeVoiceChatSettings(JSON.stringify({ backgroundFloatingCallEnabled: false }))
        .backgroundFloatingCallEnabled
    ).toBe(false)
  })
})

describe('BackgroundRpcKeepaliveController against official socket-deadline-clock', () => {
  it('prevents background socket dormancy during active background call and restores background state on hangup', async () => {
    vi.useFakeTimers()
    try {
      let appState: 'active' | 'background' = 'active'
      let connState: ConnectionState = 'connected'
      const stateListeners = new Set<(state: ConnectionState) => void>()
      const notifyForegroundSpy = vi.fn()

      const fakeClient = {
        getState: () => connState,
        notifyForeground: notifyForegroundSpy,
        onStateChange: (listener: (state: ConnectionState) => void) => {
          stateListeners.add(listener)
          return () => stateListeners.delete(listener)
        }
      } as unknown as RpcClient

      const keepalive = new BackgroundRpcKeepaliveController({
        getClient: () => fakeClient,
        getAppState: () => appState
      })

      recordSocketDeadlineAppState('active')
      keepalive.setActive(true)

      // Official connection-revival-triggers marks socket-deadline-clock as background.
      appState = 'background'
      recordSocketDeadlineAppState('background')
      expect(isAppInBackground()).toBe(true)

      keepalive.onAppStateChange('background')
      await vi.advanceTimersByTimeAsync(150)
      // Keepalive cancels background parking and nudges focus to cancel Relay's 30s suspend grace.
      expect(isAppInBackground()).toBe(false)
      expect(notifyForegroundSpy).toHaveBeenCalledWith('focus')

      // If socket drops to reconnecting in background, keepalive immediately nudges redial.
      await vi.advanceTimersByTimeAsync(3_500)
      connState = 'reconnecting'
      for (const listener of stateListeners) {
        listener('reconnecting')
      }
      expect(notifyForegroundSpy).toHaveBeenCalledTimes(2)

      // When call hangs up while still in background, real background state is restored.
      keepalive.setActive(false)
      expect(isAppInBackground()).toBe(true)
      keepalive.dispose()
    } finally {
      recordSocketDeadlineAppState('active')
      vi.useRealTimers()
    }
  })
})
