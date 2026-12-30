import { Pressable, Text, View } from 'react-native'
import { Check, RefreshCw, Volume2, X } from 'lucide-react-native'
import { useThemedStyles } from '../../../theme/themed-styles'
import { EDGE_VOICE_PRESETS } from '../settings'
import type { RelayHealthStatus } from '../tts/relay-edge-tts-provider'
import { voiceChatSettingsStyles, type SettingsVisualColors } from './voice-chat-settings-styles'

type Props = {
  vis: SettingsVisualColors
  hasLastReply: boolean
  isPreviewing: boolean
  fallbackNotice?: string | null
  errorMessage?: string | null
  onReplayLastReply?: () => void
  onPreviewVoice: () => void
  onClose: () => void
}

export function VoiceChatSettingsHeader({
  vis,
  hasLastReply,
  isPreviewing,
  fallbackNotice,
  errorMessage,
  onReplayLastReply,
  onPreviewVoice,
  onClose
}: Props) {
  const styles = useThemedStyles(voiceChatSettingsStyles)

  return (
    <>
      <View style={styles.handleRow}>
        <View style={[styles.handleBar, { backgroundColor: vis.handle }]} />
      </View>

      <View style={styles.header}>
        <Text style={[styles.title, { color: vis.textPrimary }]}>语音设置</Text>
        <View style={styles.headerActions}>
          {hasLastReply && onReplayLastReply ? (
            <Pressable
              style={[styles.headerPill, { backgroundColor: vis.groupCard }]}
              onPress={onReplayLastReply}
            >
              <Volume2 size={14} color={vis.textPrimary} />
              <Text style={[styles.headerPillText, { color: vis.textPrimary }]}>重播</Text>
            </Pressable>
          ) : null}
          <Pressable
            style={[styles.headerPill, { backgroundColor: vis.selectedFill }]}
            onPress={onPreviewVoice}
          >
            <Volume2 size={14} color={vis.accent} />
            <Text style={[styles.headerPillText, { color: vis.accent }]}>
              {isPreviewing ? '试听中…' : '试听'}
            </Text>
          </Pressable>
          <Pressable
            style={[styles.closeButton, { backgroundColor: vis.groupCard }]}
            onPress={onClose}
            accessibilityLabel="关闭设置"
          >
            <X size={17} color={vis.textSecondary} />
          </Pressable>
        </View>
      </View>

      {fallbackNotice || errorMessage ? (
        <View style={[styles.noticeBar, { backgroundColor: vis.groupCard }]}>
          {fallbackNotice ? (
            <Text style={styles.fallbackNoticeText} selectable>
              {fallbackNotice}
            </Text>
          ) : null}
          {errorMessage ? (
            <Text style={styles.errorNoticeText} selectable>
              {errorMessage}
            </Text>
          ) : null}
        </View>
      ) : null}
    </>
  )
}

export function VoiceChatRelayHealthRow({
  relayHealth,
  vis,
  onRefresh
}: {
  relayHealth: RelayHealthStatus
  vis: SettingsVisualColors
  onRefresh: () => void
}) {
  const styles = useThemedStyles(voiceChatSettingsStyles)

  const dotColor =
    relayHealth.state === 'online'
      ? vis.accent
      : relayHealth.state === 'offline'
        ? vis.red
        : relayHealth.state === 'checking' || relayHealth.state === 'unconfigured_auto'
          ? vis.amber
          : vis.mutedDot

  const label =
    relayHealth.state === 'online'
      ? `电脑语音插件在线 · ${relayHealth.hostLabel ?? ':1235'}`
      : relayHealth.state === 'offline'
        ? `电脑语音插件未连接 (${relayHealth.detail ?? '请检查 :1235'})`
        : relayHealth.state === 'checking'
          ? `正在检测电脑语音插件 (${relayHealth.hostLabel ?? ':1235'})…`
          : relayHealth.state === 'unconfigured_auto'
            ? '自动中转待推导 · 未识别局域网 IP (可在高级手填)'
            : '已手动关闭局域网中转 (仅手机直连)'

  return (
    <Pressable style={[styles.healthRow, { backgroundColor: vis.groupCard }]} onPress={onRefresh}>
      <View style={[styles.healthDot, { backgroundColor: dotColor }]} />
      <Text style={[styles.healthText, { color: vis.textPrimary }]} numberOfLines={1}>
        {label}
      </Text>
      <RefreshCw size={14} color={vis.textMuted} />
    </Pressable>
  )
}

export function VoicePresetChoiceSection({
  selectedVoiceId,
  isPreviewing,
  vis,
  onSelectVoice
}: {
  selectedVoiceId: string
  isPreviewing: boolean
  vis: SettingsVisualColors
  onSelectVoice: (voiceId: string) => void
}) {
  const styles = useThemedStyles(voiceChatSettingsStyles)
  return (
    <View>
      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: vis.textSecondary }]}>
          音色选择 · 点选即试听
        </Text>
      </View>
      <View style={styles.voiceGrid}>
        {EDGE_VOICE_PRESETS.map((preset) => {
          const selected = selectedVoiceId === preset.id
          return (
            <Pressable
              key={preset.id}
              style={[
                styles.voiceCard,
                {
                  backgroundColor: selected ? vis.selectedFill : vis.groupCard,
                  borderColor: selected ? vis.selectedBorder : 'transparent'
                }
              ]}
              onPress={() => onSelectVoice(preset.id)}
            >
              <View style={styles.voiceCardTop}>
                <Text
                  style={[styles.voiceLabel, { color: selected ? vis.accent : vis.textPrimary }]}
                  numberOfLines={1}
                >
                  {preset.label}
                </Text>
                {selected ? (
                  isPreviewing ? (
                    <Volume2 size={14} color={vis.accent} />
                  ) : (
                    <Check size={14} color={vis.accent} />
                  )
                ) : null}
              </View>
              <Text
                style={[styles.voiceDesc, { color: selected ? vis.textSecondary : vis.textMuted }]}
                numberOfLines={1}
              >
                {preset.description}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}
