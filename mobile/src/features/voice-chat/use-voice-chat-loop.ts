import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState, Platform } from 'react-native'
import {
  OrcaVoiceChat,
  type BackgroundCallPermissionsStatus
} from '../../../modules/orca-voice-chat/src/index'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { normalizeRecorderDbToMeterRatio } from './audio/voice-vad'
import { deriveFloatingBubblePhase } from './components/floating-dock-geometry'
import { BackgroundRpcKeepaliveController } from './session/voice-chat-background-keepalive'
import {
  DEFAULT_VOICE_CHAT_SETTINGS,
  mergeVoiceChatSettings,
  voiceChatSettingsStorage
} from './settings'
import { useVoiceChatSessionBinding } from './use-voice-chat-session-binding'
import { floatingBubbleModeForCaptureMode } from './voice-chat-bg-service-helper'
import type { VoiceChatEngineSnapshot } from './voice-chat-engine'
import {
  createVoiceChatEngine,
  loadAutoRelayUrlFromStores,
  peekAutoRelayUrl,
  resolveAutoRelayUrlViaRpc
} from './voice-chat-loop-helpers'
import { useWebViewVoiceBridge } from './webview/use-webview-voice-bridge'
import type { UseVoiceChatLoopArgs, VoiceChatController, VoiceChatSettings } from './types'

export type { UseVoiceChatLoopArgs, VoiceChatController }

function sameBgPermissions(
  a: BackgroundCallPermissionsStatus | null,
  b: BackgroundCallPermissionsStatus
): boolean {
  return (
    a !== null &&
    a.recordAudioGranted === b.recordAudioGranted &&
    a.overlayGranted === b.overlayGranted &&
    a.notificationsGranted === b.notificationsGranted &&
    a.batteryOptimizationIgnored === b.batteryOptimizationIgnored &&
    a.androidApiLevel === b.androidApiLevel
  )
}

export function useVoiceChatLoop(args: UseVoiceChatLoopArgs): VoiceChatController {
  const {
    hostId,
    worktreeId,
    executionHost,
    paneKey,
    environmentId,
    directSessionId,
    directSessionTitle
  } = args
  const supported = Platform.OS === 'android' && OrcaVoiceChat !== null
  const rpcClientRef = useRef<RpcClient | null>(null)

  const { engine, relayHolder, keepalive } = useMemo(() => {
    const holder = { autoRelayUrl: null as string | null }
    const rpcKeepalive = new BackgroundRpcKeepaliveController({
      getClient: () => rpcClientRef.current,
      getAppState: () => AppState.currentState ?? 'active'
    })
    return {
      engine: createVoiceChatEngine(holder, rpcKeepalive),
      relayHolder: holder,
      keepalive: rpcKeepalive
    }
  }, [])

  const [autoRelayUrl, setAutoRelayUrl] = useState<string | null>(() => peekAutoRelayUrl(hostId))
  const rpcDerivedRelayRef = useRef<{ hostId: string; url: string } | null>(null)
  const [settings, setSettings] = useState<VoiceChatSettings>(DEFAULT_VOICE_CHAT_SETTINGS)
  const settingsRef = useRef<VoiceChatSettings>(DEFAULT_VOICE_CHAT_SETTINGS)
  const settingsMutatedRef = useRef(false)
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<VoiceChatEngineSnapshot>(() => engine.getSnapshot())
  const [backgroundPermissions, setBackgroundPermissions] =
    useState<BackgroundCallPermissionsStatus | null>(null)

  // Reset manual tab selection whenever the user navigates to a different worktree.
  useEffect(() => {
    setSelectedTabId(null)
  }, [hostId, worktreeId, directSessionId])

  const refreshBackgroundPermissions = useCallback(async () => {
    if (!OrcaVoiceChat?.getBackgroundCallPermissionsAsync) {
      return
    }
    const status = await OrcaVoiceChat.getBackgroundCallPermissionsAsync().catch(() => null)
    if (status) {
      setBackgroundPermissions((prev) => (sameBgPermissions(prev, status) ? prev : status))
    }
  }, [])

  useEffect(() => {
    relayHolder.autoRelayUrl = autoRelayUrl
  }, [relayHolder, autoRelayUrl])

  useEffect(() => {
    let alive = true
    const peeked = peekAutoRelayUrl(hostId)
    if (peeked && rpcDerivedRelayRef.current?.hostId !== hostId) {
      relayHolder.autoRelayUrl = peeked
      setAutoRelayUrl(peeked)
    }
    void loadAutoRelayUrlFromStores(hostId).then((derived) => {
      if (!alive) {
        return
      }
      // Never let a slower store read overwrite a fresher live RPC-derived LAN IP.
      if (rpcDerivedRelayRef.current?.hostId === hostId) {
        return
      }
      relayHolder.autoRelayUrl = derived
      setAutoRelayUrl(derived)
    })
    return () => {
      alive = false
    }
  }, [hostId, relayHolder])

  useEffect(() => {
    engine.setOnSnapshot(setSnapshot)
    setSnapshot(engine.getSnapshot())
    return () => {
      engine.setOnSnapshot(null)
    }
  }, [engine])

  useEffect(() => {
    let alive = true
    void voiceChatSettingsStorage.load().then((loaded) => {
      if (!alive || settingsMutatedRef.current) {
        return
      }
      settingsRef.current = loaded
      engine.setSettings(loaded)
      setSettings(loaded)
    })
    return () => {
      alive = false
    }
  }, [engine])

  useEffect(() => {
    if (!supported) {
      return
    }
    void refreshBackgroundPermissions()
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void refreshBackgroundPermissions()
      }
    })
    return () => {
      sub.remove()
    }
  }, [supported, refreshBackgroundPermissions])

  const { targets, activeTarget, connected, rpcClient } = useVoiceChatSessionBinding({
    enabled: snapshot.enabled,
    hostId,
    worktreeId,
    executionHost,
    paneKey,
    environmentId,
    directSessionId,
    directSessionTitle,
    selectedTabId,
    engine
  })

  useEffect(() => {
    rpcClientRef.current = rpcClient
    keepalive.refreshClient()
  }, [rpcClient, keepalive])

  // Always prefer live `pairing.getDirectEndpoints` when connected to handle DHCP IP changes & Relay hosts.
  useEffect(() => {
    if (!connected || !rpcClient) {
      return
    }
    let alive = true
    void resolveAutoRelayUrlViaRpc(hostId, rpcClient).then((derived) => {
      if (alive && derived) {
        rpcDerivedRelayRef.current = { hostId, url: derived }
        relayHolder.autoRelayUrl = derived
        setAutoRelayUrl(derived)
      }
    })
    return () => {
      alive = false
    }
  }, [connected, rpcClient, hostId, relayHolder])

  useEffect(() => {
    engine.setBotDisplayName(activeTarget?.title?.trim() || '助手')
  }, [engine, activeTarget?.title])

  useWebViewVoiceBridge({
    supported,
    engine,
    rpcClientRef,
    routeKey: `${hostId}:${worktreeId ?? ''}:${directSessionId ?? ''}`,
    speakingMessageId: snapshot.speakingMessageId,
    stopBubblePlayback:
      snapshot.recorderPhase === 'capturing' ||
      snapshot.state === 'speaking' ||
      snapshot.speakingMessageId !== null
  })

  useEffect(() => {
    if (!snapshot.messageSpeakNotice) {
      return
    }
    const timer = setTimeout(() => {
      engine.clearMessageSpeakNotice()
    }, 5_500)
    return () => clearTimeout(timer)
  }, [snapshot.messageSpeakNotice, engine])

  useEffect(() => {
    if (!snapshot.enabled || !OrcaVoiceChat) {
      return
    }
    const levelSub = OrcaVoiceChat.addListener('onRecorderLevel', (event) => {
      engine.handleRecorderLevel(event)
    })
    const maxSub = OrcaVoiceChat.addListener('onRecorderMaxDuration', () => {
      engine.handleRecorderMaxDuration()
    })
    const errSub = OrcaVoiceChat.addListener('onRecorderError', (event) => {
      engine.handleRecorderError(event)
    })
    const focusSub = OrcaVoiceChat.addListener('onAudioFocusChanged', (event) => {
      engine.handleAudioFocusChange(event)
    })
    const bubbleSub = OrcaVoiceChat.addListener('onFloatingBubbleAction', (event) => {
      engine.handleFloatingBubbleAction(event.action)
    })
    const svcSub = OrcaVoiceChat.addListener('onBackgroundServiceState', (event) => {
      engine.handleBackgroundServiceState(event)
    })
    return () => {
      levelSub.remove()
      maxSub.remove()
      errSub.remove()
      focusSub.remove()
      bubbleSub.remove()
      svcSub.remove()
    }
  }, [snapshot.enabled, engine])

  useEffect(() => {
    if (!snapshot.enabled) {
      return
    }
    const sub = AppState.addEventListener('change', (nextState) => {
      keepalive.onAppStateChange(nextState)
      engine.handleAppStateChange(nextState)
    })
    return () => {
      sub.remove()
    }
  }, [snapshot.enabled, engine, keepalive])

  const latestRmsRef = useRef(-60)
  latestRmsRef.current = snapshot.voiceBandDb
  useEffect(() => {
    if (!snapshot.backgroundCallActive || !OrcaVoiceChat) {
      return
    }
    const mode = floatingBubbleModeForCaptureMode(settings.captureMode)
    const phase = deriveFloatingBubblePhase({
      state: snapshot.state,
      recorderPhase: snapshot.recorderPhase,
      muted: snapshot.muted,
      audioFocusPaused: snapshot.audioFocusPaused,
      connected,
      captureMode: settings.captureMode
    })
    const statusHint =
      phase === 'capturing'
        ? '正在录你说话'
        : phase === 'disconnected'
          ? '连接重连中'
          : mode === 'standby'
            ? '桌面悬浮球待命中 · 长按浮球说话'
            : '后台持续聆听中'
    OrcaVoiceChat.updateBackgroundCallService({
      mode,
      phase,
      muted: snapshot.muted,
      focusPaused: snapshot.audioFocusPaused !== 'none',
      callStartedAtMs: snapshot.callStartedAtMs ?? Date.now(),
      botName: activeTarget?.title?.trim() || '助手',
      statusHint,
      hasLastReply: snapshot.lastReplyText.trim().length > 0,
      rmsLevel: normalizeRecorderDbToMeterRatio(latestRmsRef.current)
    })
  }, [
    snapshot.backgroundCallActive,
    settings.captureMode,
    snapshot.state,
    snapshot.recorderPhase,
    snapshot.muted,
    snapshot.audioFocusPaused,
    snapshot.callStartedAtMs,
    snapshot.lastReplyText,
    connected,
    activeTarget?.title
  ])

  useEffect(() => {
    return () => {
      keepalive.dispose()
      engine.dispose()
    }
  }, [engine, keepalive])

  const toggleEnabled = useCallback(() => engine.toggleEnabled(), [engine])
  const stopVoiceChat = useCallback(() => engine.stopVoiceChat(), [engine])
  const toggleMute = useCallback(() => engine.toggleMute(), [engine])
  const resumeFromAudioFocusPause = useCallback(() => engine.resumeFromAudioFocusPause(), [engine])
  const interruptAndListen = useCallback(() => engine.interruptAndListen(), [engine])
  const forceStartCapture = useCallback(() => engine.forceStartCapture(), [engine])
  const finishCurrentUtterance = useCallback(() => engine.finishCurrentUtterance(), [engine])
  const cancelCurrentUtterance = useCallback(() => engine.cancelCurrentUtterance(), [engine])
  const beginHoldToTalk = useCallback(() => engine.beginHoldToTalk(), [engine])
  const commitHoldToTalk = useCallback(() => engine.commitHoldToTalk(), [engine])
  const cancelHoldToTalk = useCallback(() => engine.cancelHoldToTalk(), [engine])
  const beginQuickOrbHold = useCallback(() => engine.beginQuickOrbHold(), [engine])
  const commitQuickOrbHold = useCallback(() => engine.commitQuickOrbHold(), [engine])
  const cancelQuickOrbHold = useCallback(() => engine.cancelQuickOrbHold(), [engine])
  const retryLastFailedAudio = useCallback(() => engine.retryLastFailedAudio(), [engine])
  const previewVoice = useCallback(
    (overrideVoiceId?: string) => engine.previewVoice(overrideVoiceId),
    [engine]
  )
  const replayLastReply = useCallback(() => engine.replayLastReply(), [engine])
  const stopSpeakingMessage = useCallback(() => engine.stopSpeakingMessage(), [engine])
  const clearMessageSpeakNotice = useCallback(() => engine.clearMessageSpeakNotice(), [engine])
  const setUiMetersVisible = useCallback(
    (visible: boolean) => engine.setUiMetersVisible(visible),
    [engine]
  )
  const selectTarget = useCallback((tabId: string) => setSelectedTabId(tabId), [])

  const openOverlayPermissionSettings = useCallback(() => {
    OrcaVoiceChat?.openOverlayPermissionSettings()
  }, [])

  const openAppDetailsSettings = useCallback(() => {
    OrcaVoiceChat?.openAppDetailsSettings?.()
  }, [])

  const requestNotificationPermission = useCallback(async () => {
    if (!OrcaVoiceChat) {
      return
    }
    const res = await OrcaVoiceChat.requestNotificationPermissionAsync().catch(() => ({
      granted: false,
      canAskAgain: false
    }))
    if (!res.granted && res.canAskAgain === false) {
      OrcaVoiceChat.openNotificationSettings()
    }
    await refreshBackgroundPermissions()
  }, [refreshBackgroundPermissions])

  const requestIgnoreBatteryOptimizations = useCallback(() => {
    OrcaVoiceChat?.requestIgnoreBatteryOptimizations()
  }, [])

  const minimizeToSystemOverlay = useCallback(() => {
    const nativeMod = OrcaVoiceChat
    if (!nativeMod) {
      return
    }
    if (snapshot.backgroundCallActive) {
      nativeMod.moveAppToBackground()
      return
    }
    if (!backgroundPermissions?.overlayGranted) {
      nativeMod.openOverlayPermissionSettings()
      return
    }
    void engine.syncBackgroundCallService().then(() => {
      if (engine.getSnapshot().backgroundCallActive) {
        nativeMod.moveAppToBackground()
      }
    })
  }, [snapshot.backgroundCallActive, backgroundPermissions?.overlayGranted, engine])

  const applyNextSettings = useCallback(
    (next: VoiceChatSettings) => {
      settingsMutatedRef.current = true
      settingsRef.current = next
      engine.setSettings(next)
      setSettings(next)
      void voiceChatSettingsStorage.save(next)
    },
    [engine]
  )

  const updateSettings = useCallback(
    (patch: Partial<VoiceChatSettings>) => {
      applyNextSettings(mergeVoiceChatSettings(settingsRef.current, patch))
    },
    [applyNextSettings]
  )

  const resetSettings = useCallback(() => {
    applyNextSettings(DEFAULT_VOICE_CHAT_SETTINGS)
  }, [applyNextSettings])

  const startInMode = useCallback(
    async (mode: VoiceChatSettings['captureMode']) => {
      if (settingsRef.current.captureMode !== mode) {
        applyNextSettings(mergeVoiceChatSettings(settingsRef.current, { captureMode: mode }))
      }
      await engine.startInMode(mode)
      void refreshBackgroundPermissions()
    },
    [applyNextSettings, engine, refreshBackgroundPermissions]
  )

  return {
    supported,
    enabled: snapshot.enabled,
    state: snapshot.state,
    recorderPhase: snapshot.recorderPhase,
    captureDurationMs: snapshot.captureDurationMs,
    isPreviewing: snapshot.isPreviewing,
    muted: snapshot.muted,
    backgroundCallActive: snapshot.backgroundCallActive,
    audioFocusPaused: snapshot.audioFocusPaused,
    backgroundPermissions,
    callStartedAtMs: snapshot.callStartedAtMs,
    canRetryLastAudio: snapshot.canRetryLastAudio,
    settings,
    autoRelayUrl,
    lastSentSummary: snapshot.lastSentSummary,
    lastReplyText: snapshot.lastReplyText,
    speakingText: snapshot.speakingText,
    speakingMessageId: snapshot.speakingMessageId,
    messageSpeakNotice: snapshot.messageSpeakNotice,
    activeProviderId: snapshot.activeProviderId,
    fallbackNotice: snapshot.fallbackNotice,
    errorMessage: snapshot.errorMessage,
    micSilentWarning: snapshot.micSilentWarning,
    micPermissionDeniedPermanently: snapshot.micPermissionDeniedPermanently,
    rmsDb: snapshot.rmsDb,
    voiceBandDb: snapshot.voiceBandDb,
    thresholdDb: snapshot.thresholdDb,
    noiseFloorDb: snapshot.noiseFloorDb,
    targets,
    activeTarget,
    connected,
    toggleEnabled,
    startInMode,
    stopVoiceChat,
    toggleMute,
    resumeFromAudioFocusPause,
    interruptAndListen,
    forceStartCapture,
    finishCurrentUtterance,
    cancelCurrentUtterance,
    beginHoldToTalk,
    commitHoldToTalk,
    cancelHoldToTalk,
    beginQuickOrbHold,
    commitQuickOrbHold,
    cancelQuickOrbHold,
    retryLastFailedAudio,
    refreshBackgroundPermissions,
    openOverlayPermissionSettings,
    openAppDetailsSettings,
    requestNotificationPermission,
    requestIgnoreBatteryOptimizations,
    minimizeToSystemOverlay,
    selectTarget,
    updateSettings,
    resetSettings,
    previewVoice,
    replayLastReply,
    stopSpeakingMessage,
    clearMessageSpeakNotice,
    setUiMetersVisible
  }
}
