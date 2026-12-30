import { useEffect, useRef } from 'react'
import {
  Animated,
  Pressable,
  Text,
  View,
  type GestureResponderHandlers,
  type LayoutChangeEvent
} from 'react-native'
import { AudioLines, Mic, MicOff, Pause, Phone } from 'lucide-react-native'
import type { HoldToTalkPhase } from '../audio/hold-to-talk-controller'
import type { VoiceChatState } from '../types'
import { formatCallElapsed } from './floating-dock-geometry'
import { voiceOverlayStyles as styles } from './voice-chat-overlay-styles'
import type { VoiceVisualPalette } from './voice-chat-visual-tokens'
import { VoiceWaveBars } from './VoiceWaveBars'

type Props = {
  dockPos: Animated.ValueXY
  panHandlers: GestureResponderHandlers
  maxRowWidth: number
  menuOnLeft: boolean
  animationsPaused?: boolean
  enabled: boolean
  isCallMode: boolean
  state: VoiceChatState
  recorderPhase: 'idle' | 'armed' | 'capturing'
  muted: boolean
  focusPaused: boolean
  voiceBandDb: number
  callElapsedMs: number
  quickHoldPhase: HoldToTalkPhase
  speakingMessageId: string | null
  messageSpeakNotice: string | null
  palette: VoiceVisualPalette
  onLayout: (event: LayoutChangeEvent) => void
  onClearNotice: () => void
}

/**
 * Unified collapsed floating orb showing live voice status at a glance:
 * off / standby (emerald ring + "待命") / call listening (solid green + breathing halo + MM:SS) /
 * recording (reactive bars) / thinking / speaking (indigo + animated bars).
 * Short tap opens panel in place; long press (>=280ms) quick-records; drag repositions & snaps.
 */
export function VoiceChatFloatingOrb({
  dockPos,
  panHandlers,
  maxRowWidth,
  menuOnLeft,
  animationsPaused = false,
  enabled,
  isCallMode,
  state,
  recorderPhase,
  muted,
  focusPaused,
  voiceBandDb,
  callElapsedMs,
  quickHoldPhase,
  speakingMessageId,
  messageSpeakNotice,
  palette,
  onLayout,
  onClearNotice
}: Props) {
  const pulse = useRef(new Animated.Value(0)).current

  const isQuickHolding = quickHoldPhase !== 'idle'
  const isSpeaking =
    !isQuickHolding && ((enabled && state === 'speaking') || speakingMessageId !== null)
  const isThinking =
    !isQuickHolding && enabled && (state === 'sending' || state === 'waiting_reply')
  const isCapturing =
    isQuickHolding || (enabled && state === 'listening' && recorderPhase === 'capturing')
  const isCallListening =
    enabled && isCallMode && state === 'listening' && !muted && !focusPaused && !isCapturing
  const isStandby =
    enabled && !isCallMode && state === 'listening' && !muted && !focusPaused && !isCapturing
  const showHalo = !animationsPaused && (isSpeaking || isCapturing || isCallListening)

  useEffect(() => {
    if (!showHalo) {
      pulse.stopAnimation()
      pulse.setValue(0)
      return
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 950, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 950, useNativeDriver: true })
      ])
    )
    loop.start()
    return () => loop.stop()
  }, [pulse, showHalo])

  const bgColor = (() => {
    if (quickHoldPhase === 'cancelling') {
      return palette.dangerRed
    }
    if (isCapturing) {
      return palette.wechatGreen
    }
    if (isSpeaking) {
      return palette.indigo
    }
    if (isThinking) {
      return palette.orbBg
    }
    if (focusPaused && enabled) {
      return palette.amberTint
    }
    if (enabled && isCallMode && !muted) {
      return palette.wechatGreen
    }
    if (isStandby) {
      return palette.wechatGreenTint
    }
    return palette.orbBg
  })()

  const borderColor = (() => {
    if (quickHoldPhase === 'cancelling') {
      return palette.dangerRed
    }
    if (isCapturing || (enabled && isCallMode && !muted)) {
      return palette.cardBg
    }
    if (isSpeaking || isThinking) {
      return palette.indigo
    }
    if (focusPaused && enabled) {
      return palette.amberText
    }
    if (isCallListening || isStandby) {
      return palette.wechatGreen
    }
    return palette.orbBorder
  })()

  const haloColor =
    quickHoldPhase === 'cancelling'
      ? palette.dangerRed
      : isSpeaking
        ? palette.indigo
        : palette.wechatGreen

  const onSolidAccent =
    quickHoldPhase === 'cancelling' ||
    isCapturing ||
    isSpeaking ||
    (enabled && isCallMode && !muted && !focusPaused && !isThinking)

  const subLabel = (() => {
    if (quickHoldPhase === 'cancelling') {
      return '取消'
    }
    if (isCapturing) {
      return '录音'
    }
    if (isSpeaking) {
      return '播报'
    }
    if (isThinking) {
      return '思考'
    }
    if (enabled && focusPaused) {
      return '暂停'
    }
    if (enabled && muted) {
      return '静音'
    }
    if (enabled && isCallMode) {
      return formatCallElapsed(callElapsedMs)
    }
    if (enabled) {
      return '待命'
    }
    return null
  })()

  const subLabelColor = onSolidAccent
    ? '#FFFFFF'
    : isThinking
      ? palette.indigo
      : focusPaused && enabled
        ? palette.amberText
        : isCallListening || isStandby
          ? palette.wechatGreen
          : palette.textSecondary

  const accessibilityLabel = isSpeaking
    ? '语音悬浮球：正在播报，单击展开面板，长按打断并录音'
    : isCapturing
      ? '语音悬浮球：正在录音'
      : enabled
        ? '语音悬浮球：已开启，单击展开面板，长按直接说话'
        : '语音悬浮球：单击展开面板，长按直接说话，拖动调整位置'

  return (
    <Animated.View
      onLayout={onLayout}
      style={[
        styles.floatingAnchor,
        {
          maxWidth: maxRowWidth,
          transform: [{ translateX: dockPos.x }, { translateY: dockPos.y }]
        }
      ]}
    >
      <View style={[styles.orbRow, menuOnLeft ? styles.orbRowLeft : styles.orbRowRight]}>
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          style={styles.orbWrapper}
          {...panHandlers}
        >
          {showHalo ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.orbHalo,
                {
                  backgroundColor: haloColor,
                  opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.34, 0] }),
                  transform: [
                    { scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.36] }) }
                  ]
                }
              ]}
            />
          ) : null}

          <View
            style={[
              styles.orbButton,
              {
                backgroundColor: bgColor,
                borderColor,
                shadowColor: palette.shadowColor
              }
            ]}
          >
            {isSpeaking ? (
              <VoiceWaveBars
                mode="speaking"
                paused={animationsPaused}
                color="#FFFFFF"
                barCount={4}
                maxHeight={16}
                barWidth={3}
                gap={2.5}
              />
            ) : isCapturing ? (
              <VoiceWaveBars
                mode="reactive"
                paused={animationsPaused}
                rmsDb={voiceBandDb}
                color="#FFFFFF"
                barCount={4}
                maxHeight={16}
                barWidth={3}
                gap={2.5}
              />
            ) : isThinking ? (
              <VoiceWaveBars
                mode="thinking"
                paused={animationsPaused}
                color={palette.indigo}
                barCount={3}
                maxHeight={14}
                barWidth={3}
                gap={3}
              />
            ) : enabled && focusPaused ? (
              <Pause size={17} color={palette.amberText} />
            ) : enabled && muted ? (
              <MicOff size={17} color={palette.textSecondary} />
            ) : enabled && isCallMode ? (
              <Phone size={16} color="#FFFFFF" />
            ) : enabled ? (
              <Mic size={18} color={palette.wechatGreen} />
            ) : (
              <AudioLines size={22} color={palette.wechatGreen} />
            )}

            {subLabel ? (
              <Text style={[styles.orbSubLabel, { color: subLabelColor }]} numberOfLines={1}>
                {subLabel}
              </Text>
            ) : null}
          </View>
        </View>

        {messageSpeakNotice ? (
          <Pressable
            onPress={onClearNotice}
            style={[
              styles.noticePill,
              {
                maxWidth: Math.max(120, maxRowWidth - 62),
                flexShrink: 1,
                backgroundColor: palette.cardBg,
                borderColor: palette.cardBorder,
                shadowColor: palette.shadowColor
              }
            ]}
          >
            <Text style={[styles.noticeText, { color: palette.textPrimary }]} numberOfLines={2}>
              {messageSpeakNotice}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </Animated.View>
  )
}
