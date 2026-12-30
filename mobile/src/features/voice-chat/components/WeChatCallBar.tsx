import { useEffect, useRef } from 'react'
import { Animated, Pressable, Text, View, type PanResponderInstance } from 'react-native'
import {
  Check,
  Copy,
  Mic,
  MicOff,
  Minimize2,
  Phone,
  PhoneOff,
  PictureInPicture2,
  Play,
  RefreshCw,
  Settings2,
  Square,
  Volume2
} from 'lucide-react-native'
import type { VoiceChatController } from '../types'
import { formatCallElapsed } from './floating-dock-geometry'
import type { VoiceVisualPalette } from './voice-chat-visual-tokens'
import { VoiceWaveBars } from './VoiceWaveBars'
import { wechatCallStyles as styles } from './wechat-call-styles'

type WeChatCallCardProps = {
  controller: VoiceChatController
  elapsedMs: number
  palette: VoiceVisualPalette
  dragPanHandlers: PanResponderInstance['panHandlers']
  copiedDiag: boolean
  onCopyDiag: () => void
  onSwitchToPtt: () => void
  onMinimize: () => void
  onOpenSettings: () => void
}

/** Clean WeChat-style voice call card with global floating-bubble entry and audio-focus recovery. */
export function WeChatCallCard({
  controller,
  elapsedMs,
  palette,
  dragPanHandlers,
  copiedDiag,
  onCopyDiag,
  onSwitchToPtt,
  onMinimize,
  onOpenSettings
}: WeChatCallCardProps) {
  const isCapturing = controller.state === 'listening' && controller.recorderPhase === 'capturing'
  const hasLastReply = controller.lastReplyText.trim().length > 0
  const botName = controller.activeTarget?.title?.trim() || '助手'
  const activeAlert = controller.errorMessage ?? controller.micSilentWarning
  const focusPaused = controller.audioFocusPaused !== 'none'
  const overlayGranted = controller.backgroundPermissions?.overlayGranted === true
  const needsOverlayPermission =
    controller.settings.backgroundFloatingCallEnabled &&
    !controller.backgroundCallActive &&
    controller.backgroundPermissions !== null &&
    !overlayGranted

  const statusText = (() => {
    if (focusPaused) {
      return controller.audioFocusPaused === 'transient'
        ? '音频临时中断，结束后自动恢复…'
        : '其他应用占用了音频 · 已暂停'
    }
    if (controller.muted) {
      return '已静音'
    }
    switch (controller.state) {
      case 'listening':
        return isCapturing ? '正在听你说…' : '正在听你说'
      case 'sending':
        return '发送语音中…'
      case 'waiting_reply':
        return '思考回复中…'
      case 'speaking':
        return `${botName} 说话中…`
      case 'error':
        return '通话遇到异常'
      default:
        return '语音通话'
    }
  })()

  const waveMode =
    controller.muted || focusPaused
      ? 'idle'
      : controller.state === 'speaking'
        ? 'speaking'
        : controller.state === 'sending' || controller.state === 'waiting_reply'
          ? 'thinking'
          : controller.state === 'listening'
            ? 'reactive'
            : 'idle'

  const waveColor = focusPaused
    ? palette.amberText
    : controller.state === 'speaking'
      ? palette.indigo
      : controller.muted
        ? palette.textMuted
        : palette.wechatGreen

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
          <Pressable onPress={onSwitchToPtt} style={styles.modeTab}>
            <Text style={[styles.modeTabText, { color: palette.textSecondary }]}>发语音</Text>
          </Pressable>
          <View style={[styles.modeTab, { backgroundColor: palette.wechatGreen }]}>
            <Text style={[styles.modeTabText, { color: palette.onWechatGreen }]}>通话</Text>
          </View>
        </View>

        <Text style={[styles.timerText, { color: palette.textSecondary }]}>
          {formatCallElapsed(elapsedMs)}
        </Text>

        <View style={styles.topIcons}>
          {controller.settings.backgroundFloatingCallEnabled ? (
            <Pressable
              accessibilityLabel="切到系统全局悬浮窗"
              onPress={controller.minimizeToSystemOverlay}
              style={[
                styles.topIconBtn,
                {
                  backgroundColor: controller.backgroundCallActive
                    ? palette.wechatGreenTint
                    : palette.cardSubtleBg
                }
              ]}
            >
              <PictureInPicture2
                size={15}
                color={controller.backgroundCallActive ? palette.wechatGreen : palette.textPrimary}
              />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityLabel="应用内最小化为浮球"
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
        </View>
      </View>

      <View
        style={[
          styles.statusStrip,
          { backgroundColor: focusPaused ? palette.amberTint : palette.cardSubtleBg }
        ]}
      >
        <VoiceWaveBars
          mode={waveMode}
          rmsDb={controller.voiceBandDb}
          color={waveColor}
          barCount={5}
          maxHeight={20}
          barWidth={3.5}
          gap={3}
        />
        <Text
          style={[
            styles.statusLabel,
            { color: focusPaused ? palette.amberText : palette.textPrimary }
          ]}
          numberOfLines={1}
        >
          {statusText}
        </Text>
        {focusPaused ? (
          <Pressable
            onPress={controller.resumeFromAudioFocusPause}
            style={[styles.bgHintAction, { backgroundColor: palette.wechatGreen }]}
          >
            <Text style={[styles.bgHintActionText, { color: palette.onWechatGreen }]}>
              恢复聆听
            </Text>
          </Pressable>
        ) : controller.state === 'speaking' && controller.speakingText ? (
          <Text style={[styles.captionText, { color: palette.textMuted }]} numberOfLines={1}>
            {controller.speakingText}
          </Text>
        ) : null}
      </View>

      {controller.backgroundCallActive ? (
        <View style={[styles.bgHintRow, { backgroundColor: palette.wechatGreenTint }]}>
          <Text style={[styles.bgHintText, { color: palette.wechatGreen }]} numberOfLines={1}>
            全局悬浮通话已就绪 · 切其他软件或桌面自动悬浮并持续收音
          </Text>
        </View>
      ) : needsOverlayPermission ? (
        <View style={[styles.bgHintRow, { backgroundColor: palette.amberTint }]}>
          <Text style={[styles.bgHintText, { color: palette.amberText }]} numberOfLines={1}>
            开启悬浮窗权限后，切其他软件也能悬浮并持续听你说
          </Text>
          <Pressable
            onPress={controller.openOverlayPermissionSettings}
            style={[styles.bgHintAction, { backgroundColor: palette.indigo }]}
          >
            <Text style={[styles.bgHintActionText, { color: palette.onIndigo }]}>去开启</Text>
          </Pressable>
        </View>
      ) : null}

      {activeAlert ? (
        <View
          style={[
            styles.alertBox,
            {
              backgroundColor:
                controller.errorMessage !== null ? palette.dangerRedTint : palette.amberTint
            }
          ]}
        >
          <Text
            style={[
              styles.alertText,
              {
                color: controller.errorMessage !== null ? palette.dangerRed : palette.amberText
              }
            ]}
            numberOfLines={3}
          >
            {activeAlert}
          </Text>
          <View style={styles.alertActions}>
            {controller.micPermissionDeniedPermanently ? (
              <Pressable
                onPress={controller.openAppDetailsSettings}
                style={[styles.alertChip, { backgroundColor: palette.indigo }]}
              >
                <Settings2 size={11} color={palette.onIndigo} />
                <Text style={[styles.alertChipText, { color: palette.onIndigo }]}>去系统设置</Text>
              </Pressable>
            ) : null}
            {controller.canRetryLastAudio ? (
              <Pressable
                onPress={controller.retryLastFailedAudio}
                style={[styles.alertChip, { backgroundColor: palette.indigo }]}
              >
                <RefreshCw size={11} color={palette.onIndigo} />
                <Text style={[styles.alertChipText, { color: palette.onIndigo }]}>重试发送</Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={onCopyDiag}
              style={[styles.alertChip, { backgroundColor: palette.cardBg }]}
            >
              {copiedDiag ? (
                <Check size={11} color={palette.wechatGreen} />
              ) : (
                <Copy size={11} color={palette.textSecondary} />
              )}
              <Text style={[styles.alertChipText, { color: palette.textSecondary }]}>
                {copiedDiag ? '已复制' : '复制诊断'}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={styles.circleRow}>
        <View style={styles.circleItem}>
          <Pressable
            accessibilityLabel={
              focusPaused ? '恢复聆听' : controller.muted ? '取消静音' : '闭麦静音'
            }
            onPress={focusPaused ? controller.resumeFromAudioFocusPause : controller.toggleMute}
            style={[
              styles.circleBtn,
              {
                backgroundColor: focusPaused
                  ? palette.wechatGreen
                  : controller.muted
                    ? palette.textPrimary
                    : palette.cardSubtleBg
              }
            ]}
          >
            {focusPaused ? (
              <Play size={20} color={palette.onWechatGreen} />
            ) : controller.muted ? (
              <MicOff size={20} color={palette.cardBg} />
            ) : (
              <Mic size={20} color={palette.textPrimary} />
            )}
          </Pressable>
          <Text style={[styles.circleLabel, { color: palette.textSecondary }]}>
            {focusPaused ? '恢复' : controller.muted ? '已静音' : '静音'}
          </Text>
        </View>

        <View style={styles.circleItem}>
          <Pressable
            accessibilityLabel={controller.state === 'speaking' ? '打断播报' : '重播上一句'}
            onPress={
              controller.state === 'speaking'
                ? controller.interruptAndListen
                : controller.replayLastReply
            }
            disabled={controller.state !== 'speaking' && !hasLastReply}
            style={[
              styles.circleBtn,
              {
                backgroundColor:
                  controller.state === 'speaking' ? palette.indigoTint : palette.cardSubtleBg,
                opacity: controller.state !== 'speaking' && !hasLastReply ? 0.42 : 1
              }
            ]}
          >
            {controller.state === 'speaking' ? (
              <Square size={18} color={palette.indigo} />
            ) : (
              <Volume2 size={20} color={palette.textPrimary} />
            )}
          </Pressable>
          <Text style={[styles.circleLabel, { color: palette.textSecondary }]}>
            {controller.state === 'speaking' ? '打断' : '重播'}
          </Text>
        </View>

        <View style={styles.circleItem}>
          <Pressable
            accessibilityLabel="挂断语音通话"
            onPress={controller.stopVoiceChat}
            style={[styles.circleBtn, { backgroundColor: palette.dangerRed }]}
          >
            <PhoneOff size={20} color={palette.onDangerRed} />
          </Pressable>
          <Text style={[styles.circleLabel, { color: palette.dangerRed }]}>挂断</Text>
        </View>
      </View>
    </View>
  )
}

type MinimizedCallBallProps = {
  elapsedMs: number
  muted: boolean
  speaking: boolean
  palette: VoiceVisualPalette
  onPress: () => void
}

/** Minimized WeChat green pulsing circular call orb with live MM:SS timer. */
export function MinimizedCallBall({
  elapsedMs,
  muted,
  speaking,
  palette,
  onPress
}: MinimizedCallBallProps) {
  const pulse = useRef(new Animated.Value(0)).current

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1100, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 1100, useNativeDriver: true })
      ])
    )
    loop.start()
    return () => loop.stop()
  }, [pulse])

  const accentBg = speaking ? palette.indigo : muted ? palette.cardSubtleBg : palette.wechatGreen
  const ink = muted && !speaking ? palette.textPrimary : '#FFFFFF'

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="展开语音通话"
      onPress={onPress}
      style={styles.ballWrapper}
    >
      {!muted ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.ballHalo,
            {
              backgroundColor: accentBg,
              opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.32, 0] }),
              transform: [
                { scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.32] }) }
              ]
            }
          ]}
        />
      ) : null}
      <View
        style={[
          styles.ballBody,
          {
            backgroundColor: accentBg,
            borderColor: palette.cardBg,
            shadowColor: palette.shadowColor
          }
        ]}
      >
        {muted ? <MicOff size={17} color={ink} /> : <Phone size={16} color={ink} />}
        <Text style={[styles.ballTimer, { color: ink }]}>{formatCallElapsed(elapsedMs)}</Text>
      </View>
    </Pressable>
  )
}
