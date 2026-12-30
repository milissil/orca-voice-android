import { useEffect, useState } from 'react'
import { Pressable, Switch, Text, TextInput, View } from 'react-native'
import { Check, Copy, RotateCcw } from 'lucide-react-native'
import { useThemedStyles } from '../../../theme/themed-styles'
import { normalizeRecorderDbToMeterRatio } from '../audio/voice-vad'
import { VAD_THRESHOLD_OFFSET_OPTIONS } from '../settings'
import {
  EDGE_TTS_RELAY_DISABLED_SENTINEL,
  isEdgeTtsRelayExplicitlyDisabled
} from '../tts/relay-edge-tts-provider'
import type { VoiceChatSettings } from '../types'
import { voiceChatSettingsStyles, type SettingsVisualColors } from './voice-chat-settings-styles'

export type VoiceLiveMetrics = {
  voiceBandDb: number
  thresholdDb: number
  noiseFloorDb: number
}

type Props = {
  settings: VoiceChatSettings
  autoRelayUrl?: string | null
  showVadSection: boolean
  getLiveMetrics: () => VoiceLiveMetrics
  copiedDiag: boolean
  vis: SettingsVisualColors
  onUpdateSettings: (patch: Partial<VoiceChatSettings>) => void
  onCopyDiag: () => void
  onResetSettings?: () => void
}

/** Isolated 4Hz calibration reader so 16Hz mic frames never re-render the Settings ScrollView. */
function VoiceCalibrationMeter({
  getLiveMetrics,
  vis
}: {
  getLiveMetrics: () => VoiceLiveMetrics
  vis: SettingsVisualColors
}) {
  const styles = useThemedStyles(voiceChatSettingsStyles)
  const [metrics, setMetrics] = useState<VoiceLiveMetrics>(() => getLiveMetrics())

  useEffect(() => {
    setMetrics(getLiveMetrics())
    const timer = setInterval(() => {
      setMetrics(getLiveMetrics())
    }, 250)
    return () => clearInterval(timer)
  }, [getLiveMetrics])

  const liveMeterPct = Math.round(normalizeRecorderDbToMeterRatio(metrics.voiceBandDb) * 100)
  const thresholdPct = Math.round(normalizeRecorderDbToMeterRatio(metrics.thresholdDb) * 100)

  return (
    <>
      <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>
        阈值校准 (实时 {Math.round(metrics.voiceBandDb)}dB / 阈值 {Math.round(metrics.thresholdDb)}
        dB / 底噪 {Math.round(metrics.noiseFloorDb)}dB)
      </Text>
      <View style={styles.calibTrack}>
        <View
          style={[styles.calibFill, { width: `${liveMeterPct}%`, backgroundColor: vis.accent }]}
        />
        <View
          style={[styles.calibMarker, { left: `${thresholdPct}%`, backgroundColor: vis.red }]}
        />
      </View>
    </>
  )
}

/** Hairline-separated Advanced & Diagnostics panel inside the collapsible Settings card. */
export function VoiceChatAdvancedSettingsSection({
  settings,
  autoRelayUrl,
  showVadSection,
  getLiveMetrics,
  copiedDiag,
  vis,
  onUpdateSettings,
  onCopyDiag,
  onResetSettings
}: Props) {
  const styles = useThemedStyles(voiceChatSettingsStyles)
  const relayIsAuto = settings.ttsRelayUrl.trim() === ''
  const relayIsDisabled = isEdgeTtsRelayExplicitlyDisabled(settings.ttsRelayUrl)

  return (
    <View style={styles.advancedBody}>
      <View style={[styles.hairline, { backgroundColor: vis.divider, marginTop: 0 }]} />

      <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>播报引擎</Text>
      <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
        <Pressable
          style={[
            styles.segmentedItem,
            settings.providerId === 'edge' && [
              styles.segmentedItemActive,
              { backgroundColor: vis.segmentedActive }
            ]
          ]}
          onPress={() => onUpdateSettings({ providerId: 'edge' })}
        >
          <Text
            style={[
              styles.segmentedLabel,
              { color: settings.providerId === 'edge' ? vis.textPrimary : vis.textSecondary },
              settings.providerId === 'edge' && styles.segmentedLabelActive
            ]}
          >
            Edge 拟真语音 (免费)
          </Text>
        </Pressable>
        <Pressable
          style={[
            styles.segmentedItem,
            settings.providerId === 'system' && [
              styles.segmentedItemActive,
              { backgroundColor: vis.segmentedActive }
            ]
          ]}
          onPress={() => onUpdateSettings({ providerId: 'system' })}
        >
          <Text
            style={[
              styles.segmentedLabel,
              { color: settings.providerId === 'system' ? vis.textPrimary : vis.textSecondary },
              settings.providerId === 'system' && styles.segmentedLabelActive
            ]}
          >
            系统离线语音
          </Text>
        </Pressable>
      </View>

      {settings.providerId === 'edge' ? (
        <>
          <View style={[styles.hairline, { backgroundColor: vis.divider }]} />
          <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>
            电脑 Edge-TTS 局域网中转
          </Text>
          <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
            <Pressable
              style={[
                styles.segmentedItem,
                relayIsAuto && [
                  styles.segmentedItemActive,
                  { backgroundColor: vis.segmentedActive }
                ]
              ]}
              onPress={() => onUpdateSettings({ ttsRelayUrl: '' })}
            >
              <Text
                style={[
                  styles.segmentedLabel,
                  { color: relayIsAuto ? vis.textPrimary : vis.textSecondary },
                  relayIsAuto && styles.segmentedLabelActive
                ]}
                numberOfLines={1}
              >
                自动 ({autoRelayUrl ? autoRelayUrl.replace(/^https?:\/\//, '') : '配对电脑:1235'})
              </Text>
            </Pressable>
            <Pressable
              style={[
                styles.segmentedItem,
                relayIsDisabled && [
                  styles.segmentedItemActive,
                  { backgroundColor: vis.segmentedActive }
                ]
              ]}
              onPress={() => onUpdateSettings({ ttsRelayUrl: EDGE_TTS_RELAY_DISABLED_SENTINEL })}
            >
              <Text
                style={[
                  styles.segmentedLabel,
                  { color: relayIsDisabled ? vis.textPrimary : vis.textSecondary },
                  relayIsDisabled && styles.segmentedLabelActive
                ]}
              >
                关闭中转
              </Text>
            </Pressable>
          </View>
          <TextInput
            style={[styles.relayInput, { backgroundColor: vis.subtleFill, color: vis.textPrimary }]}
            value={relayIsDisabled ? '' : settings.ttsRelayUrl}
            onChangeText={(value) => onUpdateSettings({ ttsRelayUrl: value })}
            placeholder={
              autoRelayUrl
                ? `留空自动使用 ${autoRelayUrl}`
                : '手动填写电脑局域网地址，如 http://192.168.1.100:1235'
            }
            placeholderTextColor={vis.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />

          <View style={[styles.hairline, { backgroundColor: vis.divider }]} />
          <View style={styles.switchRow}>
            <View style={styles.switchTextCol}>
              <Text style={[styles.switchLabel, { color: vis.textPrimary }]}>
                断网自动降级系统语音
              </Text>
              <Text style={[styles.switchHint, { color: vis.textMuted }]}>
                需手机已安装系统离线 TTS 引擎才生效
              </Text>
            </View>
            <Switch
              value={settings.autoFallbackToSystemTts}
              onValueChange={(value) => onUpdateSettings({ autoFallbackToSystemTts: value })}
              trackColor={{ false: vis.segmentedTrack, true: vis.accent }}
              thumbColor="#FFFFFF"
            />
          </View>
        </>
      ) : null}

      {showVadSection ? (
        <>
          <View style={[styles.hairline, { backgroundColor: vis.divider }]} />
          <VoiceCalibrationMeter getLiveMetrics={getLiveMetrics} vis={vis} />
          <View style={styles.chipRow}>
            {VAD_THRESHOLD_OFFSET_OPTIONS.map((opt) => {
              const selected = settings.vadThresholdOffsetDb === opt.db
              return (
                <Pressable
                  key={opt.db}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? vis.selectedFill : vis.subtleFill,
                      borderColor: selected ? vis.selectedBorder : 'transparent'
                    }
                  ]}
                  onPress={() => onUpdateSettings({ vadThresholdOffsetDb: opt.db })}
                >
                  <Text
                    style={[
                      styles.chipText,
                      { color: selected ? vis.accent : vis.textPrimary },
                      selected && styles.segmentedLabelActive
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              )
            })}
          </View>
        </>
      ) : null}

      <View style={[styles.hairline, { backgroundColor: vis.divider }]} />
      <View style={styles.diagRow}>
        <Pressable
          style={[styles.diagButton, { backgroundColor: vis.subtleFill }]}
          onPress={onCopyDiag}
        >
          {copiedDiag ? (
            <Check size={14} color={vis.accent} />
          ) : (
            <Copy size={14} color={vis.textSecondary} />
          )}
          <Text style={[styles.diagButtonText, { color: vis.textPrimary }]}>
            {copiedDiag ? '已复制诊断日志' : '复制诊断日志'}
          </Text>
        </Pressable>
        {onResetSettings ? (
          <Pressable
            style={[styles.resetButton, { backgroundColor: vis.subtleFill }]}
            onPress={onResetSettings}
          >
            <RotateCcw size={14} color={vis.textSecondary} />
            <Text style={[styles.diagButtonText, { color: vis.textSecondary }]}>恢复默认</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  )
}
