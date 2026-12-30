import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Animated,
  PanResponder,
  Pressable,
  Text,
  View,
  type PanResponderInstance
} from 'react-native'
import * as Haptics from 'expo-haptics'
import {
  Mic,
  Minimize2,
  PictureInPicture2,
  RotateCcw,
  Send,
  Settings2,
  Square,
  Volume2,
  X
} from 'lucide-react-native'
import { HoldToTalkStateMachine, type HoldToTalkPhase } from '../audio/hold-to-talk-controller'
import type { VoiceChatController } from '../types'
import type { VoiceVisualPalette } from './voice-chat-visual-tokens'
import { VoiceWaveBars } from './VoiceWaveBars'
import { WeChatPttStatusBanners } from './WeChatPttStatusBanners'
import { wechatBarStyles as styles } from './wechat-bar-styles'

type WeChatPttBarProps = {
  controller: VoiceChatController
  palette: VoiceVisualPalette
  dragPanHandlers: PanResponderInstance['panHandlers']
  copiedDiag: boolean
  onCopyDiag: () => void
  onSwitchToCall: () => void
  onMinimize: () => void
  onClose: () => void
  onOpenSettings: () => void
  onHoldStateChange: (state: {
    phase: HoldToTalkPhase
    elapsedMs: number
    shortToastVisible: boolean
  }) => void
}

/** WeChat-style voice send panel: default tap-to-record (no hold required) with optional press-and-hold mode. */
export function WeChatPttBar({
  controller,
  palette,
  dragPanHandlers,
  copiedDiag,
  onCopyDiag,
  onSwitchToCall,
  onMinimize,
  onClose,
  onOpenSettings,
  onHoldStateChange
}: WeChatPttBarProps) {
  const isTapMode = controller.settings.captureMode === 'manual'
  const isCapturing = controller.state === 'listening' && controller.recorderPhase === 'capturing'
  const hasLastReply = controller.lastReplyText.trim().length > 0
  const overlayGranted = controller.backgroundPermissions?.overlayGranted === true

  const machineRef = useRef(new HoldToTalkStateMachine())
  const [holdPhase, setHoldPhase] = useState<HoldToTalkPhase>('idle')
  const [shortToast, setShortToast] = useState(false)
  const scaleAnim = useRef(new Animated.Value(1)).current
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const latestRef = useRef({
    beginHoldToTalk: controller.beginHoldToTalk,
    commitHoldToTalk: controller.commitHoldToTalk,
    cancelHoldToTalk: controller.cancelHoldToTalk,
    onHoldStateChange
  })
  latestRef.current = {
    beginHoldToTalk: controller.beginHoldToTalk,
    commitHoldToTalk: controller.commitHoldToTalk,
    cancelHoldToTalk: controller.cancelHoldToTalk,
    onHoldStateChange
  }

  const stopHoldTick = () => {
    if (tickTimerRef.current !== null) {
      clearInterval(tickTimerRef.current)
      tickTimerRef.current = null
    }
  }

  const showShortToast = () => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
    }
    setShortToast(true)
    latestRef.current.onHoldStateChange({ phase: 'idle', elapsedMs: 0, shortToastVisible: true })
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setShortToast(false)
      latestRef.current.onHoldStateChange({ phase: 'idle', elapsedMs: 0, shortToastVisible: false })
    }, 1100)
  }

  useEffect(() => {
    // Auto-reset press-and-hold modal if 65s cap, audio-focus loss, error, or mode switch interrupts externally.
    if (
      holdPhase !== 'idle' &&
      (isTapMode || controller.state !== 'listening' || controller.audioFocusPaused !== 'none')
    ) {
      stopHoldTick()
      Animated.spring(scaleAnim, { toValue: 1, useNativeDriver: true }).start()
      machineRef.current.abort()
      setHoldPhase('idle')
      latestRef.current.onHoldStateChange({ phase: 'idle', elapsedMs: 0, shortToastVisible: false })
    }
  }, [holdPhase, isTapMode, controller.state, controller.audioFocusPaused, scaleAnim])

  useEffect(() => {
    return () => {
      stopHoldTick()
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current)
      }
      latestRef.current.onHoldStateChange({ phase: 'idle', elapsedMs: 0, shortToastVisible: false })
    }
  }, [])

  const holdPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          const started = latestRef.current.beginHoldToTalk()
          if (!started) {
            return
          }
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
          Animated.spring(scaleAnim, { toValue: 0.96, useNativeDriver: true }).start()
          const next = machineRef.current.pressStart(Date.now())
          setHoldPhase(next.phase)
          latestRef.current.onHoldStateChange({
            phase: next.phase,
            elapsedMs: 0,
            shortToastVisible: false
          })
          stopHoldTick()
          tickTimerRef.current = setInterval(() => {
            const cur = machineRef.current.getState(Date.now())
            latestRef.current.onHoldStateChange({
              phase: cur.phase,
              elapsedMs: cur.elapsedMs,
              shortToastVisible: false
            })
          }, 100)
        },
        onPanResponderMove: (_, g) => {
          const moved = machineRef.current.moveGesture(g.dy, Date.now())
          if (moved.phaseChanged) {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
            setHoldPhase(moved.state.phase)
          }
          latestRef.current.onHoldStateChange({
            phase: moved.state.phase,
            elapsedMs: moved.state.elapsedMs,
            shortToastVisible: false
          })
        },
        onPanResponderRelease: () => {
          stopHoldTick()
          Animated.spring(scaleAnim, { toValue: 1, useNativeDriver: true }).start()
          const res = machineRef.current.release(Date.now())
          setHoldPhase('idle')
          if (res.kind === 'send') {
            latestRef.current.onHoldStateChange({
              phase: 'idle',
              elapsedMs: 0,
              shortToastVisible: false
            })
            latestRef.current.commitHoldToTalk()
          } else if (res.kind === 'too_short') {
            latestRef.current.cancelHoldToTalk()
            showShortToast()
          } else if (res.kind === 'cancel') {
            latestRef.current.onHoldStateChange({
              phase: 'idle',
              elapsedMs: 0,
              shortToastVisible: false
            })
            latestRef.current.cancelHoldToTalk()
          }
        },
        onPanResponderTerminate: () => {
          stopHoldTick()
          Animated.spring(scaleAnim, { toValue: 1, useNativeDriver: true }).start()
          const res = machineRef.current.abort()
          setHoldPhase('idle')
          latestRef.current.onHoldStateChange({
            phase: 'idle',
            elapsedMs: 0,
            shortToastVisible: false
          })
          if (res.kind === 'cancel') {
            latestRef.current.cancelHoldToTalk()
          }
        }
      }),
    [scaleAnim]
  )

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: palette.cardBg,
          borderColor: palette.cardBorder,
          shadowColor: palette.shadowColor
        }
      ]}
    >
      <View style={styles.handleHitArea} {...dragPanHandlers}>
        <View style={[styles.dragHandle, { backgroundColor: palette.handleColor }]} />
      </View>

      <View style={styles.topRow}>
        <View style={[styles.modeSwitch, { backgroundColor: palette.cardSubtleBg }]}>
          <View style={[styles.modeTab, { backgroundColor: palette.wechatGreen }]}>
            <Text style={[styles.modeTabText, { color: palette.onWechatGreen }]}>发语音</Text>
          </View>
          <Pressable onPress={onSwitchToCall} style={styles.modeTab}>
            <Text style={[styles.modeTabText, { color: palette.textSecondary }]}>通话</Text>
          </Pressable>
        </View>

        <View style={styles.topIcons}>
          {controller.state === 'speaking' ? (
            <Pressable
              accessibilityLabel="停止播报"
              onPress={controller.interruptAndListen}
              style={[styles.iconChip, { backgroundColor: palette.indigoTint }]}
            >
              <Square size={12} color={palette.indigo} />
              <Text style={[styles.iconChipText, { color: palette.indigo }]}>停播</Text>
            </Pressable>
          ) : hasLastReply ? (
            <Pressable
              accessibilityLabel="重播上一句"
              onPress={controller.replayLastReply}
              style={[styles.iconChip, { backgroundColor: palette.cardSubtleBg }]}
            >
              <Volume2 size={13} color={palette.textPrimary} />
              <Text style={[styles.iconChipText, { color: palette.textPrimary }]}>重播</Text>
            </Pressable>
          ) : null}

          {controller.settings.backgroundFloatingCallEnabled ? (
            <Pressable
              accessibilityLabel="切到桌面全局悬浮球"
              onPress={controller.minimizeToSystemOverlay}
              style={[
                styles.topIconBtn,
                {
                  backgroundColor:
                    controller.backgroundCallActive && overlayGranted
                      ? palette.wechatGreenTint
                      : palette.cardSubtleBg
                }
              ]}
            >
              <PictureInPicture2
                size={15}
                color={
                  controller.backgroundCallActive && overlayGranted
                    ? palette.wechatGreen
                    : palette.textPrimary
                }
              />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityLabel="收起为悬浮球（保持待命与播报）"
            onPress={onMinimize}
            style={[styles.topIconBtn, { backgroundColor: palette.cardSubtleBg }]}
          >
            <Minimize2 size={15} color={palette.textPrimary} />
          </Pressable>
          <Pressable
            accessibilityLabel="语音设置"
            onPress={onOpenSettings}
            style={[styles.topIconBtn, { backgroundColor: palette.cardSubtleBg }]}
          >
            <Settings2 size={15} color={palette.textPrimary} />
          </Pressable>
          <Pressable
            accessibilityLabel="退出语音模式"
            onPress={onClose}
            style={[styles.topIconBtn, { backgroundColor: palette.cardSubtleBg }]}
          >
            <X size={15} color={palette.textSecondary} />
          </Pressable>
        </View>
      </View>

      <WeChatPttStatusBanners
        controller={controller}
        palette={palette}
        copiedDiag={copiedDiag}
        onCopyDiag={onCopyDiag}
      />

      {isTapMode ? (
        isCapturing ? (
          <View style={styles.tapRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="停止录音并发送"
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
                controller.finishCurrentUtterance()
              }}
              style={[styles.tapPrimaryBtn, { backgroundColor: palette.wechatGreen }]}
            >
              <VoiceWaveBars
                mode="reactive"
                rmsDb={controller.voiceBandDb}
                color={palette.onWechatGreen}
                barCount={3}
                maxHeight={14}
                barWidth={2.5}
                gap={2}
              />
              <Send size={14} color={palette.onWechatGreen} />
              <Text style={[styles.tapPrimaryText, { color: palette.onWechatGreen }]}>
                停止发送 · {(controller.captureDurationMs / 1000).toFixed(1)}s
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消本次录音"
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
                controller.cancelCurrentUtterance()
              }}
              style={[styles.tapCancelBtn, { backgroundColor: palette.dangerRedTint }]}
            >
              <RotateCcw size={15} color={palette.dangerRed} />
              <Text style={[styles.tapCancelText, { color: palette.dangerRed }]}>取消</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="点击开始录音"
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
              controller.forceStartCapture()
            }}
            style={[
              styles.pttButton,
              { backgroundColor: palette.pttIdleBg, borderColor: palette.cardBorder }
            ]}
          >
            <Mic size={17} color={palette.wechatGreen} />
            <Text style={[styles.pttLabel, { color: palette.textPrimary }]}>点一下 说话</Text>
          </Pressable>
        )
      ) : (
        <Animated.View style={{ transform: [{ scale: scaleAnim }] }}>
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel="按住说话"
            style={[
              styles.pttButton,
              {
                backgroundColor:
                  holdPhase === 'cancelling'
                    ? palette.dangerRedTint
                    : holdPhase === 'recording'
                      ? palette.wechatGreenTint
                      : palette.pttIdleBg,
                borderColor:
                  holdPhase === 'cancelling'
                    ? palette.dangerRed
                    : holdPhase === 'recording'
                      ? palette.wechatGreen
                      : palette.cardBorder
              }
            ]}
            {...holdPanResponder.panHandlers}
          >
            <Mic
              size={17}
              color={
                holdPhase === 'cancelling'
                  ? palette.dangerRed
                  : holdPhase === 'recording'
                    ? palette.wechatGreen
                    : palette.textPrimary
              }
            />
            <Text
              style={[
                styles.pttLabel,
                {
                  color:
                    holdPhase === 'cancelling'
                      ? palette.dangerRed
                      : holdPhase === 'recording'
                        ? palette.wechatGreen
                        : palette.textPrimary
                }
              ]}
            >
              {holdPhase === 'cancelling'
                ? '松手 取消发送'
                : holdPhase === 'recording'
                  ? '松开 结束发送'
                  : shortToast
                    ? '说话时间太短'
                    : '按住 说话'}
            </Text>
          </View>
        </Animated.View>
      )}
    </View>
  )
}
