import { StyleSheet } from 'react-native'
import { radii, spacing, type } from '../../../theme/mobile-theme'
import { themedStyleSheet } from '../../../theme/themed-styles'

export type SettingsVisualColors = {
  sheetCanvas: string
  groupCard: string
  segmentedTrack: string
  segmentedActive: string
  divider: string
  subtleFill: string
  selectedFill: string
  selectedBorder: string
  accent: string
  onAccent: string
  amber: string
  red: string
  mutedDot: string
  handle: string
  textPrimary: string
  textSecondary: string
  textMuted: string
}

export function settingsVisualColorsForScheme(scheme: 'light' | 'dark'): SettingsVisualColors {
  if (scheme === 'dark') {
    return {
      sheetCanvas: '#111113',
      groupCard: '#1C1C1F',
      segmentedTrack: '#262629',
      segmentedActive: '#36363B',
      divider: 'rgba(255, 255, 255, 0.08)',
      subtleFill: '#262629',
      selectedFill: 'rgba(31, 173, 102, 0.16)',
      selectedBorder: '#1FAD66',
      accent: '#1FAD66',
      onAccent: '#FFFFFF',
      amber: '#F59E0B',
      red: '#FF6961',
      mutedDot: '#8E8E93',
      handle: 'rgba(255, 255, 255, 0.24)',
      textPrimary: '#F5F5F7',
      textSecondary: '#AEAEB2',
      textMuted: '#8E8E93'
    }
  }
  return {
    sheetCanvas: '#F5F6F8',
    groupCard: '#FFFFFF',
    segmentedTrack: '#ECEEF2',
    segmentedActive: '#FFFFFF',
    divider: 'rgba(15, 23, 42, 0.07)',
    subtleFill: '#F2F4F7',
    selectedFill: '#EDF9F2',
    selectedBorder: '#07C160',
    accent: '#07C160',
    onAccent: '#FFFFFF',
    amber: '#D97706',
    red: '#E5484D',
    mutedDot: '#9CA3AF',
    handle: 'rgba(15, 23, 42, 0.16)',
    textPrimary: '#14171A',
    textSecondary: '#525866',
    textMuted: '#868C98'
  }
}

export const voiceChatSettingsStyles = themedStyleSheet((colors) => ({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0, 0, 0, 0.45)'
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    maxHeight: '88%',
    overflow: 'hidden'
  },
  handleRow: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 4
  },
  handleBar: {
    width: 38,
    height: 4,
    borderRadius: 2
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 12
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  headerPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.pill
  },
  headerPillText: {
    fontSize: 13,
    fontWeight: '600'
  },
  closeButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center'
  },
  noticeBar: {
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    gap: 4
  },
  fallbackNoticeText: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.statusAmberText
  },
  errorNoticeText: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.statusRed
  },
  scroll: {
    flexShrink: 1
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 24,
    gap: 14
  },
  groupCard: {
    borderRadius: 15,
    paddingHorizontal: 14,
    paddingVertical: 12
  },
  healthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12
  },
  healthDot: {
    width: 8,
    height: 8,
    borderRadius: 4
  },
  healthText: {
    fontSize: 13,
    fontWeight: '500',
    flex: 1
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
    paddingHorizontal: 4
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '600'
  },
  sectionHint: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 8,
    paddingHorizontal: 2
  },
  segmentedTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 11,
    padding: 3,
    gap: 2
  },
  segmentedItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 8.5
  },
  segmentedItemActive: {
    shadowColor: '#000000',
    shadowOpacity: 0.08,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2
  },
  segmentedLabel: {
    fontSize: 13,
    fontWeight: '500'
  },
  segmentedLabelActive: {
    fontWeight: '700'
  },
  voiceGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    rowGap: 8
  },
  voiceCard: {
    width: '48.8%',
    minHeight: 56,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 13,
    borderWidth: 1.5,
    justifyContent: 'center',
    gap: 2
  },
  voiceCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6
  },
  voiceLabel: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1
  },
  voiceDesc: {
    fontSize: 11.5
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.pill,
    borderWidth: 1
  },
  chipText: {
    fontSize: 12.5,
    fontWeight: '500'
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 11
  },
  advancedCard: {
    borderRadius: 15,
    overflow: 'hidden'
  },
  advancedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 10
  },
  advancedTitleCol: {
    flex: 1,
    gap: 2
  },
  advancedTitle: {
    fontSize: 14,
    fontWeight: '600'
  },
  advancedSubtitle: {
    fontSize: 11.5
  },
  advancedBody: {
    paddingHorizontal: 14,
    paddingBottom: 14
  },
  calibTrack: {
    position: 'relative',
    height: 7,
    borderRadius: radii.pill,
    backgroundColor: colors.translucentFill,
    overflow: 'hidden',
    marginBottom: 10
  },
  calibFill: {
    height: '100%',
    borderRadius: radii.pill
  },
  calibMarker: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
    marginLeft: -1
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12
  },
  switchTextCol: {
    flex: 1,
    gap: 2
  },
  switchLabel: {
    ...type.rowSubtitle,
    fontWeight: '600'
  },
  switchHint: {
    fontSize: 11.5,
    lineHeight: 16
  },
  relayInput: {
    fontSize: 13,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 9,
    marginTop: 8
  },
  diagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  diagButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 11
  },
  resetButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 10,
    paddingHorizontal: 13,
    borderRadius: 11
  },
  diagButtonText: {
    fontSize: 12.5,
    fontWeight: '600'
  },
  innerLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    marginBottom: 8
  },
  compactSpace: {
    gap: spacing.xs
  }
}))
