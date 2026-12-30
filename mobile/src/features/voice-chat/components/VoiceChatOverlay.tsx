import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Animated,
  AppState,
  Keyboard,
  Platform,
  useWindowDimensions,
  type LayoutChangeEvent
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import { NAV_BAR_HEIGHT } from '../../../components/nav-bar/NavBar'
import { spacing } from '../../../theme/mobile-theme'
import { useMobileColorScheme } from '../../../theme/use-mobile-color-scheme'
import { formatVoiceDiagLog } from '../diagnostics/voice-chat-diagnostics'
import { resolveVoiceSendCaptureMode } from '../settings'
import { useVoiceChatLoop, type UseVoiceChatLoopArgs } from '../use-voice-chat-loop'
import {
  computeAnchoredCardLayout,
  FLOATING_BOTTOM_COMPOSER_RESERVE_DP,
  FLOATING_EDGE_MARGIN_DP,
  peekVoiceOverlayLayoutPrefs,
  resolveClampedFloatingOverlayRect,
  voiceOverlayLayoutStorage,
  type VoiceOverlayLayoutPrefs
} from './floating-dock-geometry'
import { useAnchoredCardAnimation } from './use-anchored-card-animation'
import {
  useFloatingOrbPanResponder,
  type FloatingOrbHoldOverlayState
} from './use-floating-orb-drag'
import {
  VOICE_CARD_APPROX_HEIGHT,
  VOICE_ORB_SIZE,
  voiceOverlayStyles as styles
} from './voice-chat-overlay-styles'
import { voiceVisualPaletteForScheme } from './voice-chat-visual-tokens'
import { VoiceChatFloatingOrb } from './VoiceChatFloatingOrb'
import { VoiceChatSettingsSheet } from './VoiceChatSettingsSheet'
import { WeChatCallCard } from './WeChatCallBar'
import { WeChatPttBar } from './WeChatPttBar'
import { WeChatVoiceHoldModal } from './WeChatVoiceHoldModal'

export type VoiceChatOverlayProps = UseVoiceChatLoopArgs & {
  /** Extra top offset when a host notice banner is visible. */
  topNoticeOffset?: number
}

const NOTICE_ESTIMATED_WIDTH = 228
const MAX_EXPANDED_CARD_WIDTH = 440
const CARD_HORIZONTAL_MARGIN_DP = 12

export function VoiceChatOverlay(props: VoiceChatOverlayProps) {
  const insets = useSafeAreaInsets()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const scheme = useMobileColorScheme()
  const palette = useMemo(() => voiceVisualPaletteForScheme(scheme), [scheme])

  const [panelExpanded, setPanelExpanded] = useState(false)
  const [measuredCardHeight, setMeasuredCardHeight] = useState(VOICE_CARD_APPROX_HEIGHT)
  const [appActive, setAppActive] = useState(() => (AppState.currentState ?? 'active') === 'active')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [copiedDiag, setCopiedDiag] = useState(false)
  const [keyboardHeight, setKeyboardHeight] = useState(0)
  const [callElapsedMs, setCallElapsedMs] = useState(0)
  const [layoutPrefs, setLayoutPrefs] = useState<VoiceOverlayLayoutPrefs>(() =>
    peekVoiceOverlayLayoutPrefs()
  )
  const [holdOverlay, setHoldOverlay] = useState<FloatingOrbHoldOverlayState>({
    phase: 'idle',
    elapsedMs: 0,
    shortToastVisible: false
  })
  const [measuredOrb, setMeasuredOrb] = useState<{
    hasNotice: boolean
    width: number
    height: number
  } | null>(null)

  const controller = useVoiceChatLoop(props)
  const isCallMode = controller.settings.captureMode === 'hands_free'
  const hasNotice = Boolean(controller.messageSpeakNotice)
  const liveMetricsRef = useRef({
    voiceBandDb: controller.voiceBandDb,
    thresholdDb: controller.thresholdDb,
    noiseFloorDb: controller.noiseFloorDb
  })
  liveMetricsRef.current = {
    voiceBandDb: controller.voiceBandDb,
    thresholdDb: controller.thresholdDb,
    noiseFloorDb: controller.noiseFloorDb
  }
  const getLiveMetrics = useCallback(() => liveMetricsRef.current, [])
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), [])
  const handleRefreshBgPerms = useCallback(
    () => void controller.refreshBackgroundPermissions(),
    [controller.refreshBackgroundPermissions]
  )
  const handleRequestNotifPerm = useCallback(
    () => void controller.requestNotificationPermission(),
    [controller.requestNotificationPermission]
  )

  const activeOrbWidth =
    measuredOrb?.hasNotice === hasNotice
      ? measuredOrb.width
      : hasNotice
        ? NOTICE_ESTIMATED_WIDTH
        : VOICE_ORB_SIZE
  const activeOrbHeight = measuredOrb?.hasNotice === hasNotice ? measuredOrb.height : VOICE_ORB_SIZE
  const baseTopOffset = insets.top + NAV_BAR_HEIGHT + spacing.xs + (props.topNoticeOffset ?? 0)
  const composerReserve = keyboardHeight > 0 ? 76 : FLOATING_BOTTOM_COMPOSER_RESERVE_DP
  const bottomReserve = keyboardHeight + composerReserve

  const floatingPlacement = useMemo(
    () =>
      resolveClampedFloatingOverlayRect({
        edge: layoutPrefs.pillEdge,
        yOffset: layoutPrefs.pillYOffset,
        windowWidth,
        windowHeight,
        topBaseOffset: baseTopOffset,
        insetBottom: insets.bottom,
        actualWidth: activeOrbWidth,
        actualHeight: activeOrbHeight,
        bottomReserve
      }),
    [
      layoutPrefs.pillEdge,
      layoutPrefs.pillYOffset,
      windowWidth,
      windowHeight,
      baseTopOffset,
      insets.bottom,
      activeOrbWidth,
      activeOrbHeight,
      bottomReserve
    ]
  )
  const floatingBounds = floatingPlacement.bounds

  const handleFloatingLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextW = Math.ceil(event.nativeEvent.layout.width)
      const nextH = Math.ceil(event.nativeEvent.layout.height)
      if (nextW <= 0 || nextH <= 0) {
        return
      }
      setMeasuredOrb((prev) =>
        prev &&
        prev.hasNotice === hasNotice &&
        Math.abs(prev.width - nextW) <= 1 &&
        Math.abs(prev.height - nextH) <= 1
          ? prev
          : { hasNotice, width: nextW, height: nextH }
      )
    },
    [hasNotice]
  )

  const handleExpandedCardLayout = useCallback((event: LayoutChangeEvent) => {
    const nextH = Math.ceil(event.nativeEvent.layout.height)
    if (nextH > 40) {
      setMeasuredCardHeight((prev) => (Math.abs(prev - nextH) <= 2 ? prev : nextH))
    }
  }, [])

  // Anchor the expanded card directly to the orb's docked (x, y) edge so it opens & closes in place.
  const orbAnchorX =
    layoutPrefs.pillEdge === 'right'
      ? floatingPlacement.x + Math.max(0, activeOrbWidth - VOICE_ORB_SIZE)
      : floatingPlacement.x
  const desiredCardWidth = Math.min(
    MAX_EXPANDED_CARD_WIDTH,
    Math.max(240, windowWidth - CARD_HORIZONTAL_MARGIN_DP * 2)
  )
  const anchoredCard = useMemo(
    () =>
      computeAnchoredCardLayout({
        orbX: orbAnchorX,
        orbY: floatingPlacement.y,
        orbWidth: VOICE_ORB_SIZE,
        orbHeight: VOICE_ORB_SIZE,
        orbEdge: layoutPrefs.pillEdge,
        cardWidth: desiredCardWidth,
        cardHeight: measuredCardHeight,
        windowWidth,
        windowHeight,
        safeTop: baseTopOffset,
        safeBottom: insets.bottom,
        keyboardHeight,
        horizontalMargin: CARD_HORIZONTAL_MARGIN_DP,
        bottomComposerReserve: composerReserve
      }),
    [
      orbAnchorX,
      floatingPlacement.y,
      layoutPrefs.pillEdge,
      desiredCardWidth,
      measuredCardHeight,
      windowWidth,
      windowHeight,
      baseTopOffset,
      insets.bottom,
      keyboardHeight,
      composerReserve
    ]
  )
  const cardBounds = anchoredCard.bounds

  const dockPos = useRef(
    new Animated.ValueXY({ x: floatingPlacement.x, y: floatingPlacement.y })
  ).current
  const dockCurrentRef = useRef({ x: floatingPlacement.x, y: floatingPlacement.y })
  const isSpringingRef = useRef(false)
  const floatingBoundsRef = useRef(floatingBounds)
  floatingBoundsRef.current = floatingBounds
  const layoutPrefsRef = useRef(layoutPrefs)
  layoutPrefsRef.current = layoutPrefs
  const copiedDiagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const persistLayout = (next: VoiceOverlayLayoutPrefs) => {
    layoutPrefsRef.current = next
    setLayoutPrefs(next)
    void voiceOverlayLayoutStorage.save(next)
  }

  useEffect(() => {
    let alive = true
    void voiceOverlayLayoutStorage.load().then((loaded) => {
      if (alive) {
        layoutPrefsRef.current = loaded
        setLayoutPrefs(loaded)
      }
    })
    return () => {
      alive = false
      if (copiedDiagTimerRef.current !== null) {
        clearTimeout(copiedDiagTimerRef.current)
      }
    }
  }, [])

  // Re-clamp immediately on layout width change, rotation, or keyboard resize without killing active edge-snap springs.
  useEffect(() => {
    if (isSpringingRef.current) {
      return
    }
    const target = { x: floatingPlacement.x, y: floatingPlacement.y }
    dockCurrentRef.current = target
    dockPos.setValue(target)
  }, [dockPos, floatingPlacement.x, floatingPlacement.y])

  useEffect(() => {
    const onShow = (e: { endCoordinates?: { height?: number } }) => {
      setKeyboardHeight(Math.max(0, Math.round(e.endCoordinates?.height ?? 0)))
    }
    const onHide = () => setKeyboardHeight(0)
    const showSub = Keyboard.addListener('keyboardDidShow', onShow)
    const hideSub = Keyboard.addListener('keyboardDidHide', onHide)
    return () => {
      showSub.remove()
      hideSub.remove()
    }
  }, [])

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppActive(nextState === 'active')
    })
    return () => sub.remove()
  }, [])

  // Cut high-frequency React meter re-renders when collapsed or backgrounded.
  useEffect(() => {
    const metersNeeded =
      appActive &&
      (panelExpanded ||
        settingsOpen ||
        holdOverlay.phase !== 'idle' ||
        controller.recorderPhase === 'capturing')
    controller.setUiMetersVisible(metersNeeded)
  }, [
    appActive,
    panelExpanded,
    settingsOpen,
    holdOverlay.phase,
    controller.recorderPhase,
    controller.setUiMetersVisible
  ])

  useEffect(() => {
    if (!controller.enabled || !isCallMode || !controller.callStartedAtMs || !appActive) {
      if (!controller.enabled) {
        setCallElapsedMs(0)
      }
      return
    }
    const startAt = controller.callStartedAtMs
    setCallElapsedMs(Math.max(0, Date.now() - startAt))
    const timer = setInterval(() => {
      setCallElapsedMs(Math.max(0, Date.now() - startAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [controller.enabled, isCallMode, controller.callStartedAtMs, appActive])

  const prevEnabledRef = useRef(controller.enabled)
  useEffect(() => {
    if (prevEnabledRef.current && !controller.enabled) {
      setPanelExpanded(false)
    }
    prevEnabledRef.current = controller.enabled
  }, [controller.enabled])

  const { cardMounted, cardTop, expandAnim, cardDragResponder } = useAnchoredCardAnimation({
    panelExpanded,
    anchoredCard,
    cardBounds
  })

  const orbPanResponder = useFloatingOrbPanResponder({
    dockPos,
    dockCurrentRef,
    isSpringingRef,
    floatingBoundsRef,
    layoutPrefsRef,
    persistLayout,
    onHoldOverlayChange: setHoldOverlay,
    onShortTap: () => {
      setPanelExpanded(true)
      if (!controller.enabled) {
        void controller.startInMode(controller.settings.captureMode)
      }
    },
    onQuickHoldStart: () => {
      void controller.beginQuickOrbHold()
    },
    onQuickHoldCommit: controller.commitQuickOrbHold,
    onQuickHoldCancel: controller.cancelQuickOrbHold
  })

  if (Platform.OS !== 'android' || !controller.supported) {
    return null
  }

  const handleCopyDiag = () => {
    const report = formatVoiceDiagLog({
      enabled: controller.enabled,
      panelExpanded,
      state: controller.state,
      muted: controller.muted,
      bgCallActive: controller.backgroundCallActive,
      focusPaused: controller.audioFocusPaused,
      captureMode: controller.settings.captureMode,
      preferredSendMode: controller.settings.preferredSendMode,
      voiceBandDb: Math.round(controller.voiceBandDb),
      thresholdDb: Math.round(controller.thresholdDb),
      noiseFloorDb: Math.round(controller.noiseFloorDb),
      edgeVoice: controller.settings.edgeVoice,
      autoRelayUrl: controller.autoRelayUrl,
      target: controller.activeTarget?.title ?? 'none',
      errorMessage: controller.errorMessage,
      fallbackNotice: controller.fallbackNotice
    })
    void Clipboard.setStringAsync(report).then(() => {
      setCopiedDiag(true)
      if (copiedDiagTimerRef.current !== null) {
        clearTimeout(copiedDiagTimerRef.current)
      }
      copiedDiagTimerRef.current = setTimeout(() => {
        copiedDiagTimerRef.current = null
        setCopiedDiag(false)
      }, 2000)
    })
  }

  const menuOnLeft = layoutPrefs.pillEdge === 'right'
  const maxFloatingRowWidth = Math.max(VOICE_ORB_SIZE, windowWidth - FLOATING_EDGE_MARGIN_DP * 2)

  return (
    <>
      {!cardMounted ? (
        <VoiceChatFloatingOrb
          dockPos={dockPos}
          panHandlers={orbPanResponder.panHandlers}
          maxRowWidth={maxFloatingRowWidth}
          menuOnLeft={menuOnLeft}
          animationsPaused={!appActive}
          enabled={controller.enabled}
          isCallMode={isCallMode}
          state={controller.state}
          recorderPhase={controller.recorderPhase}
          muted={controller.muted}
          focusPaused={controller.audioFocusPaused !== 'none'}
          voiceBandDb={controller.voiceBandDb}
          callElapsedMs={callElapsedMs}
          quickHoldPhase={holdOverlay.phase}
          speakingMessageId={controller.speakingMessageId}
          messageSpeakNotice={controller.messageSpeakNotice}
          palette={palette}
          onLayout={handleFloatingLayout}
          onClearNotice={controller.clearMessageSpeakNotice}
        />
      ) : (
        <Animated.View
          pointerEvents={panelExpanded ? 'box-none' : 'none'}
          onLayout={handleExpandedCardLayout}
          style={[
            styles.expandedContainer,
            {
              left: anchoredCard.left,
              top: cardTop,
              width: anchoredCard.width,
              opacity: expandAnim,
              transform: [
                {
                  translateX: expandAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [anchoredCard.anchorShiftX, 0]
                  })
                },
                {
                  translateY: expandAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [anchoredCard.anchorShiftY, 0]
                  })
                },
                {
                  scale: expandAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0.86, 1]
                  })
                }
              ]
            }
          ]}
        >
          {isCallMode ? (
            <WeChatCallCard
              controller={controller}
              elapsedMs={callElapsedMs}
              palette={palette}
              dragPanHandlers={cardDragResponder.panHandlers}
              copiedDiag={copiedDiag}
              onCopyDiag={handleCopyDiag}
              onSwitchToPtt={() => {
                controller.updateSettings({
                  captureMode: resolveVoiceSendCaptureMode(controller.settings)
                })
              }}
              onMinimize={() => setPanelExpanded(false)}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          ) : (
            <WeChatPttBar
              controller={controller}
              palette={palette}
              dragPanHandlers={cardDragResponder.panHandlers}
              copiedDiag={copiedDiag}
              onCopyDiag={handleCopyDiag}
              onSwitchToCall={() => {
                controller.updateSettings({ captureMode: 'hands_free' })
              }}
              onMinimize={() => setPanelExpanded(false)}
              onClose={() => {
                setPanelExpanded(false)
                controller.stopVoiceChat()
              }}
              onOpenSettings={() => setSettingsOpen(true)}
              onHoldStateChange={setHoldOverlay}
            />
          )}
        </Animated.View>
      )}

      <WeChatVoiceHoldModal
        phase={holdOverlay.phase}
        elapsedMs={holdOverlay.elapsedMs}
        rmsDb={controller.rmsDb}
        shortToastVisible={holdOverlay.shortToastVisible}
        palette={palette}
      />

      <VoiceChatSettingsSheet
        visible={settingsOpen}
        settings={controller.settings}
        autoRelayUrl={controller.autoRelayUrl}
        targets={controller.targets}
        activeTarget={controller.activeTarget}
        isPreviewing={controller.isPreviewing}
        hasLastReply={controller.lastReplyText.trim().length > 0}
        getLiveMetrics={getLiveMetrics}
        fallbackNotice={controller.fallbackNotice}
        errorMessage={controller.errorMessage}
        backgroundPermissions={controller.backgroundPermissions}
        onRefreshBackgroundPermissions={handleRefreshBgPerms}
        onOpenOverlayPermissionSettings={controller.openOverlayPermissionSettings}
        onOpenAppDetailsSettings={controller.openAppDetailsSettings}
        onRequestNotificationPermission={handleRequestNotifPerm}
        onRequestIgnoreBatteryOptimizations={controller.requestIgnoreBatteryOptimizations}
        onSelectTarget={controller.selectTarget}
        onUpdateSettings={controller.updateSettings}
        onResetSettings={controller.resetSettings}
        onPreviewVoice={controller.previewVoice}
        onReplayLastReply={controller.replayLastReply}
        onClose={handleCloseSettings}
      />
    </>
  )
}
