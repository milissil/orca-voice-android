import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_VAD_MAX_UTTERANCE_MS,
  formatRawAudioVoicePrompt,
  normalizeRecorderDbToMeterRatio,
  VoiceActivityDetector
} from './audio/voice-vad'
import {
  clearVoiceDiag,
  formatVoiceDiagLog,
  getVoiceDiagEntries,
  logVoiceDiag
} from './diagnostics/voice-chat-diagnostics'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import { DEFAULT_VOICE_CHAT_SETTINGS } from './settings'
import {
  deriveEdgeTtsRelayUrlFromHostEndpoint,
  RelayEdgeTtsProvider,
  resolveEffectiveEdgeTtsRelayUrl
} from './tts/relay-edge-tts-provider'
import type { TtsAudioAsset, TtsProvider } from './types'
import {
  MIC_SILENT_WARNING_TEXT,
  VOICE_ECHO_GUARD_COOLDOWN_MS,
  VOICE_POST_PLAYBACK_CALIBRATION_MS,
  VoiceChatEngine,
  type VoiceChatRecorderDriver
} from './voice-chat-engine'

const SPEECH_FRAME = {
  rmsDb: -16,
  voiceBandDb: -17,
  voiceBandRatio: 0.76,
  zcr: 0.12,
  crestFactor: 3.8,
  frameMs: 60
} as const

const QUIET_FRAME = {
  rmsDb: -48,
  voiceBandDb: -50,
  voiceBandRatio: 0.25,
  zcr: 0.18,
  crestFactor: 3,
  frameMs: 60
} as const

describe('VoiceActivityDetector: anti-noise hands-free VAD without STT', () => {
  it('rejects 2.4s ambient noise, 1.3s phone bumps/clicks, and short bursts while committing real Mandarin speech and capping at 60s', () => {
    const vad = new VoiceActivityDetector({
      sensitivity: 'medium',
      silenceTimeoutMs: 1500
    })

    // 1. 2.4s steady light ambient noise (simulating false-trigger #1: voice-1798601352387.m4a) never triggers.
    for (let i = 0; i < 40; i++) {
      const d = vad.feed({
        rmsDb: i % 5 === 0 ? -31.5 : -35.5,
        voiceBandDb: i % 5 === 0 ? -34 : -38,
        voiceBandRatio: 0.3,
        zcr: 0.22,
        crestFactor: 3.4,
        frameMs: 60
      })
      expect(d.action).toBe('none')
      expect(d.phase).toBe('armed')
    }

    // 2. 1.3s phone knock / desk tap + cloth friction (simulating false-trigger #2: voice-1798601457874.m4a) never commits.
    const bumpSequence = [
      // Low-frequency thump with high crest factor
      { rmsDb: -11, voiceBandDb: -24, voiceBandRatio: 0.15, zcr: 0.008, crestFactor: 12.4 },
      { rmsDb: -14, voiceBandDb: -25, voiceBandRatio: 0.19, zcr: 0.014, crestFactor: 10.2 },
      // Brief cloth/handling rustle (high ZCR, low voice band ratio)
      { rmsDb: -20, voiceBandDb: -26, voiceBandRatio: 0.31, zcr: 0.47, crestFactor: 6.2 },
      { rmsDb: -24, voiceBandDb: -29, voiceBandRatio: 0.33, zcr: 0.44, crestFactor: 5.8 }
    ]
    for (const frame of bumpSequence) {
      const d = vad.feed({ ...frame, frameMs: 60 })
      expect(d.action).toBe('none')
      expect(d.phase).toBe('armed')
    }
    for (let i = 0; i < 18; i++) {
      expect(vad.feed(QUIET_FRAME).action).toBe('none')
    }

    // 3. Brief 240ms cough (<420ms minVoicedMs) enters speaking on frame 4 then discards promptly on silence.
    for (let i = 0; i < 3; i++) {
      expect(vad.feed(SPEECH_FRAME).action).toBe('none')
    }
    expect(vad.feed(SPEECH_FRAME).action).toBe('begin_capture')
    let discardDecision = vad.feed(QUIET_FRAME)
    for (let i = 0; i < 8 && discardDecision.action === 'none'; i++) {
      discardDecision = vad.feed(QUIET_FRAME)
    }
    expect(discardDecision).toMatchObject({
      action: 'discard',
      reason: 'too_short',
      phase: 'armed'
    })

    // 4. Real Mandarin speech (600ms voiced >= 420ms) followed by 1500ms silence commits with trailing silence trimmed.
    for (let i = 0; i < 3; i++) {
      expect(vad.feed(SPEECH_FRAME).action).toBe('none')
    }
    expect(vad.feed(SPEECH_FRAME).action).toBe('begin_capture')
    for (let i = 0; i < 6; i++) {
      expect(vad.feed(SPEECH_FRAME).action).toBe('none')
    }
    let commitDecision = vad.feed(QUIET_FRAME)
    for (let i = 0; i < 30 && commitDecision.action === 'none'; i++) {
      commitDecision = vad.feed(QUIET_FRAME)
    }
    expect(commitDecision).toMatchObject({
      action: 'commit',
      reason: 'silence',
      phase: 'armed',
      trimTrailingSilenceMs: 1250
    })

    // 5. Soft speech (-38 dBFS) on a low-gain phone in a quiet room (-52 dBFS) STILL triggers in default medium mode!
    const quietVad = new VoiceActivityDetector({ sensitivity: 'medium', silenceTimeoutMs: 1500 })
    for (let i = 0; i < 6; i++) {
      expect(
        quietVad.feed({
          rmsDb: -52,
          voiceBandDb: -53,
          voiceBandRatio: 0.28,
          zcr: 0.2,
          crestFactor: 3,
          frameMs: 60
        }).action
      ).toBe('none')
    }
    const softSpeech = {
      rmsDb: -37,
      voiceBandDb: -38,
      voiceBandRatio: 0.72,
      zcr: 0.12,
      crestFactor: 3.6,
      frameMs: 60
    }
    for (let i = 0; i < 3; i++) {
      expect(quietVad.feed(softSpeech).action).toBe('none')
    }
    expect(quietVad.feed(softSpeech).action).toBe('begin_capture')

    // 6. Continuous speech hits 60s cap and commits cleanly without waiting for silence.
    vad.reset(false)
    for (let i = 0; i < 3; i++) {
      expect(vad.feed(SPEECH_FRAME).action).toBe('none')
    }
    expect(vad.feed(SPEECH_FRAME).action).toBe('begin_capture')
    for (let i = 0; i < 4; i++) {
      expect(vad.feed(SPEECH_FRAME).action).toBe('none')
    }
    const capDecision = vad.feed({
      ...SPEECH_FRAME,
      captureDurationMs: DEFAULT_VAD_MAX_UTTERANCE_MS
    })
    expect(capDecision).toMatchObject({
      action: 'commit',
      reason: 'max_duration',
      phase: 'armed',
      trimTrailingSilenceMs: 0
    })

    expect(normalizeRecorderDbToMeterRatio(-60)).toBeCloseTo(0.04)
    expect(normalizeRecorderDbToMeterRatio(-6)).toBe(1)
    expect(formatRawAudioVoicePrompt('C:\\tmp\\voice.m4a', 12_300, 73_728)).toBe(
      '听原声 · 12.3s · 72 KB：\nC:\\tmp\\voice.m4a'
    )
    expect(formatRawAudioVoicePrompt('C:\\tmp\\voice.m4a', 4_500, 1_572_864)).toBe(
      '听原声 · 4.5s · 1.5 MB：\nC:\\tmp\\voice.m4a'
    )
    expect(formatRawAudioVoicePrompt('C:\\tmp\\voice.m4a', 0, 73_728)).toBe(
      '听原声 · 72 KB：\nC:\\tmp\\voice.m4a'
    )
    expect(formatRawAudioVoicePrompt('C:\\tmp\\voice.m4a', 2450)).toBe(
      '听原声 · 2.5s：\nC:\\tmp\\voice.m4a'
    )
    expect(formatRawAudioVoicePrompt('C:\\tmp\\voice.m4a')).toBe('听原声：\nC:\\tmp\\voice.m4a')
  })

  it('tracks elevated noisy-environment fan/street/keyboard floor in low (防噪) mode and still captures near-field speech', () => {
    const vad = new VoiceActivityDetector({
      sensitivity: 'low',
      silenceTimeoutMs: 1500
    })
    vad.beginFastNoiseCalibration(VOICE_POST_PLAYBACK_CALIBRATION_MS)

    // 3 seconds of loud steady street/fan ambient (-24 dBFS) mixed with periodic keyboard clacks (-14 dBFS, high crest).
    for (let i = 0; i < 50; i++) {
      const isKeyboardTap = i % 9 === 4
      const d = vad.feed(
        isKeyboardTap
          ? {
              rmsDb: -12,
              voiceBandDb: -15,
              voiceBandRatio: 0.44,
              zcr: 0.36,
              crestFactor: 11.8,
              frameMs: 60
            }
          : {
              rmsDb: -22,
              voiceBandDb: -25,
              voiceBandRatio: 0.36,
              zcr: 0.24,
              crestFactor: 3.2,
              frameMs: 60
            }
      )
      expect(d.action).toBe('none')
      expect(d.phase).toBe('armed')
    }

    // Floor must have adapted upward out of -48 dBFS into the noisy baseline (~ -25 dBFS).
    expect(vad.getThresholds().noiseFloorDb).toBeGreaterThan(-28)
    expect(vad.getThresholds().startDb).toBeGreaterThanOrEqual(-13)

    // Now speak clearly close to mic (-8 dBFS, high speech-band energy ratio) for 600ms, then pause in noisy room.
    const nearSpeech = {
      rmsDb: -7,
      voiceBandDb: -8,
      voiceBandRatio: 0.74,
      zcr: 0.13,
      crestFactor: 3.9,
      frameMs: 60
    }
    for (let i = 0; i < 4; i++) {
      expect(vad.feed(nearSpeech).action).toBe('none')
    }
    expect(vad.feed(nearSpeech).action).toBe('begin_capture')
    for (let i = 0; i < 6; i++) {
      expect(vad.feed(nearSpeech).action).toBe('none')
    }
    let commit = vad.feed({
      rmsDb: -22,
      voiceBandDb: -25,
      voiceBandRatio: 0.36,
      zcr: 0.24,
      crestFactor: 3.2,
      frameMs: 60
    })
    for (let i = 0; i < 30 && commit.action === 'none'; i++) {
      commit = vad.feed({
        rmsDb: -22,
        voiceBandDb: -25,
        voiceBandRatio: 0.36,
        zcr: 0.24,
        crestFactor: 3.2,
        frameMs: 60
      })
    }
    expect(commit).toMatchObject({ action: 'commit', reason: 'silence', phase: 'armed' })
  })
})

describe('VoiceChatEngine: 750ms cooldown, secondary buffer check, manual zero-false-trigger mode, and preview', () => {
  it('enforces 750ms echo cooldown + post-playback reverb rejection, discards native no_speech_detected, and supports zero-trigger manual mode', async () => {
    vi.useFakeTimers()
    try {
      let appState = 'active'
      let busy = false
      const enqueuedSentences: string[][] = []
      const stopAllSpy = vi.fn(() => {
        busy = false
      })
      const deletedFiles: string[] = []
      const startMonitoringSpy = vi.fn(async () => ({
        started: true,
        sampleRate: 16_000,
        nsEnabled: true,
        agcDisabled: true
      }))
      const beginCaptureSpy = vi.fn(() => ({ capturing: true }))
      const discardCaptureSpy = vi.fn(() => true)
      const stopRecorderSpy = vi.fn()
      const finishCaptureSpy = vi.fn(async () => ({
        ok: true as const,
        path: '/cache/orca-voice-chat-rec/voice-1.m4a',
        uri: 'file:///cache/orca-voice-chat-rec/voice-1.m4a',
        fileName: 'voice-1.m4a',
        mimeType: 'audio/mp4',
        format: 'm4a' as const,
        bytes: 12_345,
        durationMs: 2_400,
        voicedMs: 1_120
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
        deleteRecordedAudioFile: vi.fn((p: string) => {
          deletedFiles.push(p)
          return true
        }),
        cleanupAudioCache: vi.fn()
      }

      const engine = new VoiceChatEngine({
        isPlatformSupported: () => true,
        getNativeDriver: () => driver,
        getAppState: () => appState,
        playbackQueue: {
          enqueue: (items) => {
            busy = true
            enqueuedSentences.push([...items])
          },
          stopAll: stopAllSpy,
          isBusy: () => busy,
          dispose: vi.fn()
        }
      })

      // 1. Preview works even while disabled.
      engine.previewVoice()
      expect(engine.getSnapshot().isPreviewing).toBe(true)
      busy = false
      engine.handlePlaybackIdle()
      expect(engine.getSnapshot().isPreviewing).toBe(false)

      const sendAudioSpy = vi.fn(async () => ({
        ok: true,
        uploadedPath: 'C:\\orca\\agent-session-attachments\\uuid\\voice-1.m4a'
      }))
      const channel: VoiceChatSessionChannel = {
        supportsRawAudio: true,
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendAudioMessage: sendAudioSpy,
        beginListeningForReply: vi.fn(),
        stopListeningForReply: vi.fn(),
        dispose: vi.fn()
      }
      engine.setChannel(channel)

      await engine.startInMode('hands_free')
      await vi.advanceTimersByTimeAsync(150)
      expect(startMonitoringSpy).toHaveBeenCalledTimes(1)

      // Allow initial 2-frame calibration settle before speech.
      engine.handleRecorderLevel({
        ...QUIET_FRAME,
        peakNorm: 0.02,
        isCapturing: false,
        captureDurationMs: 0
      })
      engine.handleRecorderLevel({
        ...QUIET_FRAME,
        peakNorm: 0.02,
        isCapturing: false,
        captureDurationMs: 0
      })

      // 2. Speak -> silence -> native secondary validator rejects with `no_speech_detected` -> NO upload, auto-rearms.
      finishCaptureSpy.mockResolvedValueOnce({
        ok: false,
        error: 'no_speech_detected',
        voicedMs: 120,
        maxClusterMs: 80
      } as unknown as Awaited<ReturnType<typeof finishCaptureSpy>>)

      for (let i = 0; i < 10; i++) {
        engine.handleRecorderLevel({
          ...SPEECH_FRAME,
          peakNorm: 0.35,
          isCapturing: i >= 4,
          captureDurationMs: i >= 4 ? (i - 3) * 60 : 0
        })
      }
      for (let i = 0; i < 26; i++) {
        engine.handleRecorderLevel({
          ...QUIET_FRAME,
          peakNorm: 0.01,
          isCapturing: true,
          captureDurationMs: 600 + i * 60
        })
      }
      await vi.advanceTimersByTimeAsync(250)
      expect(finishCaptureSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ validateSpeech: true })
      )
      expect(sendAudioSpy).not.toHaveBeenCalled()
      expect(startMonitoringSpy).toHaveBeenCalledTimes(2)

      // 3. Real speech passes secondary check -> reply plays -> 750ms cooldown prevents early restart at 400ms.
      engine.handleRecorderLevel({
        ...QUIET_FRAME,
        peakNorm: 0.02,
        isCapturing: false,
        captureDurationMs: 0
      })
      engine.handleRecorderLevel({
        ...QUIET_FRAME,
        peakNorm: 0.02,
        isCapturing: false,
        captureDurationMs: 0
      })
      for (let i = 0; i < 10; i++) {
        engine.handleRecorderLevel({
          ...SPEECH_FRAME,
          peakNorm: 0.35,
          isCapturing: i >= 4,
          captureDurationMs: i >= 4 ? (i - 3) * 60 : 0
        })
      }
      for (let i = 0; i < 26; i++) {
        engine.handleRecorderLevel({
          ...QUIET_FRAME,
          peakNorm: 0.01,
          isCapturing: true,
          captureDurationMs: 600 + i * 60
        })
      }
      await vi.advanceTimersByTimeAsync(20)
      expect(sendAudioSpy).toHaveBeenCalledTimes(1)
      expect(deletedFiles).toEqual(['/cache/orca-voice-chat-rec/voice-1.m4a'])

      engine.handleAssistantText('听到了你的语气，马上帮你处理！')
      engine.handleTurnComplete('听到了你的语气，马上帮你处理！')
      busy = false
      engine.handlePlaybackIdle()

      // Must still be cooling down at 450ms (< 750ms)!
      expect(VOICE_ECHO_GUARD_COOLDOWN_MS).toBe(750)
      await vi.advanceTimersByTimeAsync(450)
      expect(startMonitoringSpy).toHaveBeenCalledTimes(2)

      // Resumes cleanly once full 750ms cooldown passes.
      await vi.advanceTimersByTimeAsync(350)
      expect(startMonitoringSpy).toHaveBeenCalledTimes(3)

      // Post-playback reverb tail frames during the first 500ms calibration must NOT trigger capture.
      const prevBeginCount = beginCaptureSpy.mock.calls.length
      for (let i = 0; i < 8; i++) {
        engine.handleRecorderLevel({
          rmsDb: -24,
          voiceBandDb: -26,
          voiceBandRatio: 0.38,
          zcr: 0.25,
          crestFactor: 3.5,
          peakNorm: 0.12,
          isCapturing: false,
          captureDurationMs: 0,
          frameMs: 60
        })
      }
      expect(beginCaptureSpy).toHaveBeenCalledTimes(prevBeginCount)

      // 4. Switch to Manual mode: idle releases mic (zero battery drain), loud noise NEVER auto-triggers; manual tap skips VAD validation and sends.
      engine.setSettings({ ...DEFAULT_VOICE_CHAT_SETTINGS, captureMode: 'manual' })
      for (let i = 0; i < 15; i++) {
        engine.handleRecorderLevel({
          ...SPEECH_FRAME,
          peakNorm: 0.6,
          isCapturing: false,
          captureDurationMs: 0
        })
      }
      expect(beginCaptureSpy).toHaveBeenCalledTimes(prevBeginCount)
      expect(engine.getSnapshot().recorderPhase).toBe('idle')

      engine.forceStartCapture()
      await vi.advanceTimersByTimeAsync(20)
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      // Long silence in manual mode must NOT auto-commit.
      for (let i = 0; i < 40; i++) {
        engine.handleRecorderLevel({
          ...QUIET_FRAME,
          peakNorm: 0.01,
          isCapturing: true,
          captureDurationMs: i * 60
        })
      }
      expect(engine.getSnapshot().recorderPhase).toBe('capturing')
      expect(sendAudioSpy).toHaveBeenCalledTimes(1)

      engine.finishCurrentUtterance()
      await vi.advanceTimersByTimeAsync(20)
      expect(finishCaptureSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ validateSpeech: false })
      )
      expect(sendAudioSpy).toHaveBeenCalledTimes(2)

      // 5. Return to listening, then verify all-zero / mic-preemption watchdog alerts after ~3.6s and clears when signal resumes.
      engine.interruptAndListen()
      await vi.advanceTimersByTimeAsync(220)
      for (let i = 0; i < 62; i++) {
        engine.handleRecorderLevel({
          rmsDb: -60,
          voiceBandDb: -60,
          peakNorm: 0,
          allZero: true,
          isCapturing: false,
          captureDurationMs: 0,
          frameMs: 60
        })
      }
      expect(engine.getSnapshot().micSilentWarning).toBe(MIC_SILENT_WARNING_TEXT)
      engine.handleRecorderLevel({
        ...QUIET_FRAME,
        rmsDb: -44,
        voiceBandDb: -46,
        peakNorm: 0.02,
        allZero: false,
        isCapturing: false,
        captureDurationMs: 0
      })
      expect(engine.getSnapshot().micSilentWarning).toBeNull()

      // 6. Replay latest assistant reply speaks cached text cleanly and returns to listening after 750ms cooldown.
      const prevEnqueuedCount = enqueuedSentences.length
      engine.replayLastReply()
      expect(enqueuedSentences.length).toBe(prevEnqueuedCount + 1)
      expect(enqueuedSentences[enqueuedSentences.length - 1]?.join('')).toContain('听到了你的语气')
      expect(engine.getSnapshot().state).toBe('speaking')
      busy = false
      engine.handlePlaybackIdle()
      await vi.advanceTimersByTimeAsync(VOICE_ECHO_GUARD_COOLDOWN_MS + 50)
      expect(engine.getSnapshot().state).toBe('listening')

      // 7. Background pause stops recorder cleanly.
      appState = 'background'
      engine.handleAppStateChange('background')
      expect(engine.getSnapshot().recorderPhase).toBe('idle')
      engine.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RelayEdgeTtsProvider & diagnostics ring buffer', () => {
  it('derives LAN relay URL from paired host endpoint, prefers relay, falls back to direct Edge, and preserves both errors', async () => {
    expect(deriveEdgeTtsRelayUrlFromHostEndpoint('ws://192.168.1.100:39123')).toBe(
      'http://192.168.1.100:1235'
    )
    expect(deriveEdgeTtsRelayUrlFromHostEndpoint('192.168.1.100:4100')).toBe(
      'http://192.168.1.100:1235'
    )
    expect(deriveEdgeTtsRelayUrlFromHostEndpoint('http://127.0.0.1:39123')).toBeNull()
    expect(resolveEffectiveEdgeTtsRelayUrl('', 'http://192.168.1.100:1235')).toBe(
      'http://192.168.1.100:1235'
    )
    expect(resolveEffectiveEdgeTtsRelayUrl('off', 'http://192.168.1.100:1235')).toBeNull()
    expect(resolveEffectiveEdgeTtsRelayUrl('192.168.1.101:1235/', null)).toBe(
      'http://192.168.1.101:1235'
    )

    let relayMode: 'ok' | 'fail' = 'ok'
    let directMode: 'ok' | 'fail' = 'ok'
    const relayFetchSpy = vi.fn(async () =>
      relayMode === 'ok'
        ? {
            ok: true as const,
            uri: 'file:///cache/tts-relay-1.mp3',
            bytes: 18_432,
            chunks: 1
          }
        : {
            ok: false as const,
            statusCode: 0,
            error: 'ConnectException: connection refused'
          }
    )
    const directSynthSpy = vi.fn(async (): Promise<TtsAudioAsset> => {
      if (directMode === 'fail') {
        throw new Error('SocketTimeoutException: connect timed out')
      }
      return {
        kind: 'file',
        uri: 'file:///cache/tts-direct-1.mp3',
        providerId: 'edge',
        bytes: 16_000,
        deleteAfterPlay: true
      }
    })
    const directProvider: TtsProvider = {
      id: 'edge',
      displayName: 'Edge Direct',
      requiresNetwork: true,
      synthesize: directSynthSpy
    }

    const provider = new RelayEdgeTtsProvider(
      { fetchRelayAudio: relayFetchSpy, cancelFetch: vi.fn() },
      directProvider,
      () => 'http://192.168.1.100:1235'
    )

    const a1 = await provider.synthesize({
      text: '局域网中转测试',
      voice: 'zh-CN-XiaoyiNeural',
      locale: 'zh-CN',
      rate: 1,
      requestId: 'tts-0-1'
    })
    expect(a1).toMatchObject({ kind: 'file', providerId: 'edge-relay', bytes: 18_432 })
    expect(directSynthSpy).not.toHaveBeenCalled()

    relayMode = 'fail'
    const a2 = await provider.synthesize({
      text: '直连回落测试',
      voice: 'zh-CN-XiaoyiNeural',
      locale: 'zh-CN',
      rate: 1,
      requestId: 'tts-0-2'
    })
    expect(a2).toMatchObject({ kind: 'file', providerId: 'edge', bytes: 16_000 })
    expect(directSynthSpy).toHaveBeenCalledTimes(1)

    directMode = 'fail'
    await expect(
      provider.synthesize({
        text: '双失败透明报错',
        voice: 'zh-CN-XiaoyiNeural',
        locale: 'zh-CN',
        rate: 1,
        requestId: 'tts-0-3'
      })
    ).rejects.toThrow(
      /\[中转 192\.168\.1\.100:1235\].*ConnectException.*\[直连\].*SocketTimeoutException/
    )

    clearVoiceDiag()
    for (let i = 1; i <= 35; i++) {
      logVoiceDiag('step', `entry-${i}`)
    }
    expect(getVoiceDiagEntries()).toHaveLength(30)
    expect(getVoiceDiagEntries()[0]?.detail).toBe('entry-6')
    expect(getVoiceDiagEntries()[29]?.detail).toBe('entry-35')
    const formatted = formatVoiceDiagLog({ relay: 'http://192.168.1.100:1235' })
    expect(formatted).toContain('relay: http://192.168.1.100:1235')
    expect(formatted).toContain('[step] entry-35')
  })
})
