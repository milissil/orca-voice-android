import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Clipboard from 'expo-clipboard'
import { ChevronDown, ChevronUp } from 'lucide-react-native'
import type { BackgroundCallPermissionsStatus } from '../../../../modules/orca-voice-chat/src/index'
import { useThemedStyles } from '../../../theme/themed-styles'
import { useMobileColorScheme } from '../../../theme/use-mobile-color-scheme'
import { formatVoiceDiagLog } from '../diagnostics/voice-chat-diagnostics'
import {
  formatSpeechRateLabel,
  shouldShowHandsFreeVadSettings,
  SILENCE_TIMEOUT_OPTIONS,
  SPEECH_RATE_OPTIONS,
  VAD_SENSITIVITY_OPTIONS
} from '../settings'
import {
  probeEdgeTtsRelayHealth,
  resolveEffectiveEdgeTtsRelayUrl,
  resolveMissingRelayHealthStatus,
  type RelayHealthStatus
} from '../tts/relay-edge-tts-provider'
import type { VoiceCaptureMode, VoiceChatSessionTarget, VoiceChatSettings } from '../types'
import { BackgroundCallPermissionsSection } from './BackgroundCallPermissionsSection'
import {
  VoiceChatAdvancedSettingsSection,
  type VoiceLiveMetrics
} from './VoiceChatAdvancedSettingsSection'
import {
  VoiceChatRelayHealthRow,
  VoiceChatSettingsHeader,
  VoicePresetChoiceSection
} from './VoiceChatSettingsHeader'
import {
  settingsVisualColorsForScheme,
  voiceChatSettingsStyles
} from './voice-chat-settings-styles'

const DEFAULT_LIVE_METRICS_GETTER = (): VoiceLiveMetrics => ({
  voiceBandDb: -60,
  thresholdDb: -42,
  noiseFloorDb: -52
})

type Props = {
  visible: boolean
  settings: VoiceChatSettings
  autoRelayUrl?: string | null
  targets: readonly VoiceChatSessionTarget[]
  activeTarget: VoiceChatSessionTarget | null
  isPreviewing?: boolean
  hasLastReply?: boolean
  getLiveMetrics?: () => VoiceLiveMetrics
  fallbackNotice?: string | null
  errorMessage?: string | null
  backgroundPermissions?: BackgroundCallPermissionsStatus | null
  onRefreshBackgroundPermissions?: () => void
  onOpenOverlayPermissionSettings?: () => void
  onOpenAppDetailsSettings?: () => void
  onRequestNotificationPermission?: () => void
  onRequestIgnoreBatteryOptimizations?: () => void
  onSelectTarget: (tabId: string) => void
  onUpdateSettings: (patch: Partial<VoiceChatSettings>) => void
  onResetSettings?: () => void
  onPreviewVoice: (overrideVoiceId?: string) => void
  onReplayLastReply?: () => void
  onClose: () => void
}

const CAPTURE_MODE_OPTIONS: readonly { id: VoiceCaptureMode; label: string; hint: string }[] = [
  { id: 'ptt', label: '按住说', hint: '像微信发语音：按住说话、松开发送、上滑取消，零误触发' },
  { id: 'manual', label: '点按录', hint: '点一下开始录、再点一下发送，适合长段连续发言' },
  { id: 'hands_free', label: '免提通话', hint: '开口自动录并在停顿后发送，支持切后台全局悬浮通话' }
]

export const VoiceChatSettingsSheet = memo(function VoiceChatSettingsSheet({
  visible,
  settings,
  autoRelayUrl,
  targets,
  activeTarget,
  isPreviewing = false,
  hasLastReply = false,
  getLiveMetrics = DEFAULT_LIVE_METRICS_GETTER,
  fallbackNotice,
  errorMessage,
  backgroundPermissions = null,
  onRefreshBackgroundPermissions,
  onOpenOverlayPermissionSettings,
  onOpenAppDetailsSettings,
  onRequestNotificationPermission,
  onRequestIgnoreBatteryOptimizations,
  onSelectTarget,
  onUpdateSettings,
  onResetSettings,
  onPreviewVoice,
  onReplayLastReply,
  onClose
}: Props) {
  const insets = useSafeAreaInsets()
  const scheme = useMobileColorScheme()
  const vis = useMemo(() => settingsVisualColorsForScheme(scheme), [scheme])
  const styles = useThemedStyles(voiceChatSettingsStyles)
  const [copiedDiag, setCopiedDiag] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [relayHealth, setRelayHealth] = useState<RelayHealthStatus>({
    state: 'checking',
    hostLabel: null
  })
  const copiedDiagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const healthProbeSeqRef = useRef(0)
  const refreshBgPermsRef = useRef(onRefreshBackgroundPermissions)
  refreshBgPermsRef.current = onRefreshBackgroundPermissions

  const effectiveRelayUrl = resolveEffectiveEdgeTtsRelayUrl(settings.ttsRelayUrl, autoRelayUrl)
  const showVadSection = shouldShowHandsFreeVadSettings(settings.captureMode)
  const activeModeMeta =
    CAPTURE_MODE_OPTIONS.find((item) => item.id === settings.captureMode) ??
    CAPTURE_MODE_OPTIONS[0]!

  const refreshRelayHealth = useCallback(() => {
    const seq = ++healthProbeSeqRef.current
    if (!effectiveRelayUrl) {
      setRelayHealth(resolveMissingRelayHealthStatus(settings.ttsRelayUrl))
      return
    }
    setRelayHealth({ state: 'checking', hostLabel: effectiveRelayUrl.replace(/^https?:\/\//, '') })
    void probeEdgeTtsRelayHealth(effectiveRelayUrl).then((res) => {
      if (seq === healthProbeSeqRef.current) {
        setRelayHealth(res)
      }
    })
  }, [effectiveRelayUrl, settings.ttsRelayUrl])

  // Only refresh permissions & probe /health when sheet opens or target relay URL genuinely changes
  // (never include unstable callback props in deps to prevent infinite re-render loops).
  useEffect(() => {
    if (!visible) {
      return
    }
    refreshBgPermsRef.current?.()
    if (settings.providerId === 'edge') {
      refreshRelayHealth()
    }
  }, [visible, settings.providerId, refreshRelayHealth])

  useEffect(() => {
    return () => {
      healthProbeSeqRef.current += 1
      if (copiedDiagTimerRef.current !== null) {
        clearTimeout(copiedDiagTimerRef.current)
      }
    }
  }, [])

  const handleCopyDiag = () => {
    const report = formatVoiceDiagLog({
      providerId: settings.providerId,
      edgeVoice: settings.edgeVoice,
      speechRate: settings.speechRate,
      silenceTimeoutMs: settings.silenceTimeoutMs,
      captureMode: settings.captureMode,
      bgFloating: settings.backgroundFloatingCallEnabled,
      overlayPerm: backgroundPermissions?.overlayGranted ?? false,
      notifPerm: backgroundPermissions?.notificationsGranted ?? false,
      batteryIgnored: backgroundPermissions?.batteryOptimizationIgnored ?? false,
      vadSensitivity: settings.vadSensitivity,
      vadThresholdOffsetDb: settings.vadThresholdOffsetDb,
      relayConfigured: settings.ttsRelayUrl || '(auto)',
      relayEffective: effectiveRelayUrl ?? '(unresolved)',
      relayHealth: `${relayHealth.state}${relayHealth.detail ? `:${relayHealth.detail}` : ''}`,
      target: activeTarget
        ? `${activeTarget.kind}:${activeTarget.kind === 'structured' ? activeTarget.sessionId : activeTarget.terminalHandle}`
        : 'none',
      fallbackNotice: fallbackNotice ?? null,
      errorMessage: errorMessage ?? null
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

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel="关闭语音设置"
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: vis.sheetCanvas,
              paddingBottom: Math.max(insets.bottom, 14) + 22
            }
          ]}
        >
          <VoiceChatSettingsHeader
            vis={vis}
            hasLastReply={hasLastReply}
            isPreviewing={isPreviewing}
            fallbackNotice={fallbackNotice}
            errorMessage={errorMessage}
            onReplayLastReply={onReplayLastReply}
            onPreviewVoice={() => onPreviewVoice()}
            onClose={onClose}
          />

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            overScrollMode="always"
            showsVerticalScrollIndicator
          >
            {settings.providerId === 'edge' ? (
              <VoiceChatRelayHealthRow
                relayHealth={relayHealth}
                vis={vis}
                onRefresh={refreshRelayHealth}
              />
            ) : null}

            {targets.length > 1 ? (
              <View style={[styles.groupCard, { backgroundColor: vis.groupCard }]}>
                <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>对讲目标会话</Text>
                <View style={styles.chipRow}>
                  {targets.map((target) => {
                    const selected = activeTarget?.tabId === target.tabId
                    return (
                      <Pressable
                        key={target.tabId}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? vis.selectedFill : vis.subtleFill,
                            borderColor: selected ? vis.selectedBorder : 'transparent'
                          }
                        ]}
                        onPress={() => onSelectTarget(target.tabId)}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? vis.accent : vis.textPrimary },
                            selected && styles.segmentedLabelActive
                          ]}
                          numberOfLines={1}
                        >
                          {target.title}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>
            ) : null}

            <View>
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.sectionTitle, { color: vis.textSecondary }]}>交互模式</Text>
              </View>
              <View style={[styles.groupCard, { backgroundColor: vis.groupCard }]}>
                <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
                  {CAPTURE_MODE_OPTIONS.map((opt) => {
                    const selected = settings.captureMode === opt.id
                    return (
                      <Pressable
                        key={opt.id}
                        style={[
                          styles.segmentedItem,
                          selected && [
                            styles.segmentedItemActive,
                            { backgroundColor: vis.segmentedActive }
                          ]
                        ]}
                        onPress={() => onUpdateSettings({ captureMode: opt.id })}
                      >
                        <Text
                          style={[
                            styles.segmentedLabel,
                            { color: selected ? vis.textPrimary : vis.textSecondary },
                            selected && styles.segmentedLabelActive
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
                <Text style={[styles.sectionHint, { color: vis.textMuted }]}>
                  {activeModeMeta.hint}
                </Text>
              </View>
            </View>

            <BackgroundCallPermissionsSection
              enabled={settings.backgroundFloatingCallEnabled}
              permissions={backgroundPermissions}
              vis={vis}
              onToggleEnabled={(value) => {
                onUpdateSettings({ backgroundFloatingCallEnabled: value })
                if (value && backgroundPermissions && !backgroundPermissions.overlayGranted) {
                  onOpenOverlayPermissionSettings?.()
                }
              }}
              onOpenOverlaySettings={() => onOpenOverlayPermissionSettings?.()}
              onOpenAppDetailsSettings={onOpenAppDetailsSettings}
              onRequestNotifications={() => onRequestNotificationPermission?.()}
              onRequestIgnoreBattery={() => onRequestIgnoreBatteryOptimizations?.()}
            />

            {settings.providerId === 'edge' ? (
              <VoicePresetChoiceSection
                selectedVoiceId={settings.edgeVoice}
                isPreviewing={isPreviewing}
                vis={vis}
                onSelectVoice={(voiceId) => {
                  onUpdateSettings({ edgeVoice: voiceId })
                  onPreviewVoice(voiceId)
                }}
              />
            ) : null}

            <View>
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.sectionTitle, { color: vis.textSecondary }]}>播报语速</Text>
              </View>
              <View style={[styles.groupCard, { backgroundColor: vis.groupCard }]}>
                <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
                  {SPEECH_RATE_OPTIONS.map((rate) => {
                    const selected = Math.abs(settings.speechRate - rate) < 0.01
                    return (
                      <Pressable
                        key={rate}
                        style={[
                          styles.segmentedItem,
                          selected && [
                            styles.segmentedItemActive,
                            { backgroundColor: vis.segmentedActive }
                          ]
                        ]}
                        onPress={() => onUpdateSettings({ speechRate: rate })}
                      >
                        <Text
                          style={[
                            styles.segmentedLabel,
                            { color: selected ? vis.textPrimary : vis.textSecondary },
                            selected && styles.segmentedLabelActive
                          ]}
                        >
                          {formatSpeechRateLabel(rate)}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>
            </View>

            {showVadSection ? (
              <View style={[styles.groupCard, { backgroundColor: vis.groupCard }]}>
                <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>
                  通话停顿自动发送时长
                </Text>
                <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
                  {SILENCE_TIMEOUT_OPTIONS.map((ms) => {
                    const selected = settings.silenceTimeoutMs === ms
                    return (
                      <Pressable
                        key={ms}
                        style={[
                          styles.segmentedItem,
                          selected && [
                            styles.segmentedItemActive,
                            { backgroundColor: vis.segmentedActive }
                          ]
                        ]}
                        onPress={() => onUpdateSettings({ silenceTimeoutMs: ms })}
                      >
                        <Text
                          style={[
                            styles.segmentedLabel,
                            { color: selected ? vis.textPrimary : vis.textSecondary },
                            selected && styles.segmentedLabelActive
                          ]}
                        >
                          {(ms / 1000).toFixed(1)}s
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>

                <View style={[styles.hairline, { backgroundColor: vis.divider }]} />
                <Text style={[styles.innerLabel, { color: vis.textSecondary }]}>
                  通话抗噪灵敏度 (本地 VAD)
                </Text>
                <View style={[styles.segmentedTrack, { backgroundColor: vis.segmentedTrack }]}>
                  {VAD_SENSITIVITY_OPTIONS.map((item) => {
                    const selected = settings.vadSensitivity === item.id
                    return (
                      <Pressable
                        key={item.id}
                        style={[
                          styles.segmentedItem,
                          selected && [
                            styles.segmentedItemActive,
                            { backgroundColor: vis.segmentedActive }
                          ]
                        ]}
                        onPress={() => onUpdateSettings({ vadSensitivity: item.id })}
                      >
                        <Text
                          style={[
                            styles.segmentedLabel,
                            { color: selected ? vis.textPrimary : vis.textSecondary },
                            selected && styles.segmentedLabelActive
                          ]}
                        >
                          {item.label}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              </View>
            ) : null}

            <View style={[styles.advancedCard, { backgroundColor: vis.groupCard }]}>
              <Pressable
                style={styles.advancedHeader}
                onPress={() => setAdvancedOpen((prev) => !prev)}
              >
                <View style={styles.advancedTitleCol}>
                  <Text style={[styles.advancedTitle, { color: vis.textPrimary }]}>高级与调试</Text>
                  <Text style={[styles.advancedSubtitle, { color: vis.textMuted }]}>
                    播报引擎、中转地址、阈值校准与诊断日志
                  </Text>
                </View>
                {advancedOpen ? (
                  <ChevronUp size={17} color={vis.textMuted} />
                ) : (
                  <ChevronDown size={17} color={vis.textMuted} />
                )}
              </Pressable>

              {advancedOpen ? (
                <VoiceChatAdvancedSettingsSection
                  settings={settings}
                  autoRelayUrl={autoRelayUrl}
                  showVadSection={showVadSection}
                  getLiveMetrics={getLiveMetrics}
                  copiedDiag={copiedDiag}
                  vis={vis}
                  onUpdateSettings={onUpdateSettings}
                  onCopyDiag={handleCopyDiag}
                  onResetSettings={onResetSettings}
                />
              ) : null}
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
})
