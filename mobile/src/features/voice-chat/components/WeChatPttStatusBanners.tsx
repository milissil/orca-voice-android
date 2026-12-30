import { Pressable, Text, View } from 'react-native'
import { Check, Copy, RefreshCw, Settings2 } from 'lucide-react-native'
import type { VoiceChatController } from '../types'
import type { VoiceVisualPalette } from './voice-chat-visual-tokens'
import { VoiceWaveBars } from './VoiceWaveBars'
import { wechatBarStyles as styles } from './wechat-bar-styles'

type Props = {
  controller: VoiceChatController
  palette: VoiceVisualPalette
  copiedDiag: boolean
  onCopyDiag: () => void
}

/** Busy status, desktop standby hint, and actionable error/alert strip for WeChatPttBar. */
export function WeChatPttStatusBanners({ controller, palette, copiedDiag, onCopyDiag }: Props) {
  const activeAlert = controller.errorMessage ?? controller.micSilentWarning
  const overlayGranted = controller.backgroundPermissions?.overlayGranted === true
  const needsOverlayPermission =
    controller.settings.backgroundFloatingCallEnabled &&
    controller.backgroundPermissions !== null &&
    !overlayGranted

  const busyBannerText =
    controller.state === 'sending'
      ? '正在发送原声…'
      : controller.state === 'waiting_reply'
        ? '思考回复中…'
        : controller.state === 'speaking'
          ? controller.speakingText || `${controller.activeTarget?.title || '助手'} 说话中…`
          : null

  return (
    <>
      {busyBannerText ? (
        <View style={[styles.busyRow, { backgroundColor: palette.cardSubtleBg }]}>
          <VoiceWaveBars
            mode={controller.state === 'speaking' ? 'speaking' : 'thinking'}
            color={controller.state === 'speaking' ? palette.indigo : palette.wechatGreen}
            barCount={4}
            maxHeight={16}
            barWidth={3}
            gap={3}
          />
          <Text style={[styles.busyText, { color: palette.textPrimary }]} numberOfLines={1}>
            {busyBannerText}
          </Text>
        </View>
      ) : null}

      {controller.backgroundCallActive && overlayGranted ? (
        <View style={[styles.bgHintRow, { backgroundColor: palette.wechatGreenTint }]}>
          <Text style={[styles.bgHintText, { color: palette.wechatGreen }]} numberOfLines={1}>
            发语音后台待命已就绪 · 切桌面可长按悬浮球说话，空闲零耗麦
          </Text>
        </View>
      ) : needsOverlayPermission ? (
        <View style={[styles.bgHintRow, { backgroundColor: palette.amberTint }]}>
          <Text style={[styles.bgHintText, { color: palette.amberText }]} numberOfLines={1}>
            开启悬浮窗权限后，切桌面/微信也能长按浮球发语音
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
    </>
  )
}
