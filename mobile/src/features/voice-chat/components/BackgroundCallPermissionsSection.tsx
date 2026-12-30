import { Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import { Check, ExternalLink, ShieldAlert } from 'lucide-react-native'
import type { BackgroundCallPermissionsStatus } from '../../../../modules/orca-voice-chat/src/index'
import type { SettingsVisualColors } from './voice-chat-settings-styles'

type Props = {
  enabled: boolean
  permissions: BackgroundCallPermissionsStatus | null
  vis: SettingsVisualColors
  onToggleEnabled: (next: boolean) => void
  onOpenOverlaySettings: () => void
  onOpenAppDetailsSettings?: () => void
  onRequestNotifications: () => void
  onRequestIgnoreBattery: () => void
}

/** Grouped iOS/WeChat-style card for all-mode desktop floating bubble + one-tap Android permissions. */
export function BackgroundCallPermissionsSection({
  enabled,
  permissions,
  vis,
  onToggleEnabled,
  onOpenOverlaySettings,
  onOpenAppDetailsSettings,
  onRequestNotifications,
  onRequestIgnoreBattery
}: Props) {
  const overlayOk = permissions?.overlayGranted === true
  const notifOk = permissions?.notificationsGranted === true
  const batteryOk = permissions?.batteryOptimizationIgnored === true

  return (
    <View style={[styles.card, { backgroundColor: vis.groupCard }]}>
      <View style={styles.toggleRow}>
        <View style={styles.toggleTextCol}>
          <Text style={[styles.toggleLabel, { color: vis.textPrimary }]}>切后台保持全局悬浮球</Text>
          <Text style={[styles.toggleHint, { color: vis.textMuted }]}>
            通话与发语音切到桌面/微信均显示悬浮球，可随时长按说话或听播报
          </Text>
        </View>
        <Switch
          value={enabled}
          onValueChange={onToggleEnabled}
          trackColor={{ false: vis.segmentedTrack, true: vis.accent }}
          thumbColor="#FFFFFF"
        />
      </View>

      {enabled ? (
        <>
          <View style={[styles.divider, { backgroundColor: vis.divider }]} />
          <PermissionRow
            label="悬浮窗权限 (显示在其他应用上层)"
            granted={overlayOk}
            grantedLabel="已开启"
            actionLabel="去开启"
            vis={vis}
            onPress={onOpenOverlaySettings}
          />
          <View style={[styles.divider, { backgroundColor: vis.divider }]} />
          <PermissionRow
            label="常驻通知权限 (防切后台掉线)"
            granted={notifOk}
            grantedLabel="已开启"
            actionLabel="去授权"
            vis={vis}
            onPress={onRequestNotifications}
          />
          <View style={[styles.divider, { backgroundColor: vis.divider }]} />
          <PermissionRow
            label="关闭电池优化 (防后台被杀)"
            granted={batteryOk}
            grantedLabel="已关闭限制"
            actionLabel="去设置"
            vis={vis}
            onPress={onRequestIgnoreBattery}
          />
          <View style={styles.romRow}>
            <Text style={[styles.romHint, { color: vis.textMuted }]}>
              小米 HyperOS / OPPO ColorOS / vivo OriginOS /
              华为除「悬浮窗」外，还需在应用权限中打开「后台弹出界面」并允许自启动。
            </Text>
            {onOpenAppDetailsSettings ? (
              <Pressable
                style={[styles.actionChip, { backgroundColor: vis.selectedFill }]}
                onPress={onOpenAppDetailsSettings}
              >
                <Text style={[styles.actionChipText, { color: vis.accent }]}>应用权限</Text>
                <ExternalLink size={11} color={vis.accent} />
              </Pressable>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  )
}

function PermissionRow({
  label,
  granted,
  grantedLabel,
  actionLabel,
  vis,
  onPress
}: {
  label: string
  granted: boolean
  grantedLabel: string
  actionLabel: string
  vis: SettingsVisualColors
  onPress: () => void
}) {
  return (
    <View style={styles.permRow}>
      <View style={styles.permLeft}>
        {granted ? (
          <Check size={14} color={vis.accent} />
        ) : (
          <ShieldAlert size={14} color={vis.amber} />
        )}
        <Text style={[styles.permLabel, { color: vis.textPrimary }]} numberOfLines={1}>
          {label}
        </Text>
      </View>
      {granted ? (
        <Text style={[styles.grantedText, { color: vis.accent }]}>{grantedLabel}</Text>
      ) : (
        <Pressable
          style={[styles.actionChip, { backgroundColor: vis.selectedFill }]}
          onPress={onPress}
        >
          <Text style={[styles.actionChipText, { color: vis.accent }]}>{actionLabel}</Text>
          <ExternalLink size={11} color={vis.accent} />
        </Pressable>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 15,
    paddingHorizontal: 14,
    paddingVertical: 12
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12
  },
  toggleTextCol: {
    flex: 1,
    gap: 2
  },
  toggleLabel: {
    fontSize: 14,
    fontWeight: '600'
  },
  toggleHint: {
    fontSize: 11.5,
    lineHeight: 16
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 10
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10
  },
  permLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7
  },
  permLabel: {
    fontSize: 13,
    flex: 1
  },
  grantedText: {
    fontSize: 12,
    fontWeight: '600'
  },
  actionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999
  },
  actionChipText: {
    fontSize: 12,
    fontWeight: '600'
  },
  romRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 9
  },
  romHint: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16
  }
})
