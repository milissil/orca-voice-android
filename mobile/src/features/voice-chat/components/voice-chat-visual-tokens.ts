import type { MobileColorScheme } from '../../../theme/mobile-theme'

export type VoiceVisualPalette = {
  isDark: boolean
  /** 100% opaque elevated card background (zero chat text bleed-through). */
  cardBg: string
  cardSubtleBg: string
  cardBorder: string
  orbBg: string
  orbBorder: string
  handleColor: string
  textPrimary: string
  textSecondary: string
  textMuted: string
  wechatGreen: string
  wechatGreenTint: string
  onWechatGreen: string
  indigo: string
  indigoTint: string
  onIndigo: string
  dangerRed: string
  dangerRedTint: string
  onDangerRed: string
  amberText: string
  amberTint: string
  holdModalBg: string
  holdModalCancelBg: string
  pttIdleBg: string
  pttPressedBg: string
  shadowColor: string
}

const LIGHT_VOICE_PALETTE: VoiceVisualPalette = {
  isDark: false,
  cardBg: '#FFFFFF',
  cardSubtleBg: '#F4F5F7',
  cardBorder: 'rgba(15, 23, 42, 0.09)',
  orbBg: '#FFFFFF',
  orbBorder: 'rgba(15, 23, 42, 0.12)',
  handleColor: 'rgba(15, 23, 42, 0.18)',
  textPrimary: '#111827',
  textSecondary: '#4B5563',
  textMuted: '#6B7280',
  wechatGreen: '#07C160',
  wechatGreenTint: 'rgba(7, 193, 96, 0.12)',
  onWechatGreen: '#FFFFFF',
  indigo: '#2563EB',
  indigoTint: 'rgba(37, 99, 235, 0.10)',
  onIndigo: '#FFFFFF',
  dangerRed: '#FA5151',
  dangerRedTint: 'rgba(250, 81, 81, 0.12)',
  onDangerRed: '#FFFFFF',
  amberText: '#B45309',
  amberTint: 'rgba(217, 119, 6, 0.12)',
  holdModalBg: 'rgba(24, 24, 27, 0.90)',
  holdModalCancelBg: 'rgba(225, 45, 57, 0.94)',
  pttIdleBg: '#F3F4F6',
  pttPressedBg: '#E5E7EB',
  shadowColor: '#000000'
}

const DARK_VOICE_PALETTE: VoiceVisualPalette = {
  isDark: true,
  cardBg: '#1C1C1E',
  cardSubtleBg: '#2C2C2E',
  cardBorder: 'rgba(255, 255, 255, 0.11)',
  orbBg: '#1C1C1E',
  orbBorder: 'rgba(255, 255, 255, 0.16)',
  handleColor: 'rgba(255, 255, 255, 0.24)',
  textPrimary: '#F2F2F7',
  textSecondary: '#AEAEB2',
  textMuted: '#8E8E93',
  wechatGreen: '#1FAD66',
  wechatGreenTint: 'rgba(31, 173, 102, 0.18)',
  onWechatGreen: '#FFFFFF',
  indigo: '#4D8BFF',
  indigoTint: 'rgba(77, 139, 255, 0.18)',
  onIndigo: '#FFFFFF',
  dangerRed: '#FF5E5E',
  dangerRedTint: 'rgba(255, 94, 94, 0.18)',
  onDangerRed: '#FFFFFF',
  amberText: '#F59E0B',
  amberTint: 'rgba(245, 158, 11, 0.16)',
  holdModalBg: 'rgba(34, 34, 38, 0.94)',
  holdModalCancelBg: 'rgba(218, 46, 56, 0.94)',
  pttIdleBg: '#2C2C2E',
  pttPressedBg: '#3A3A3C',
  shadowColor: '#000000'
}

export function voiceVisualPaletteForScheme(scheme: MobileColorScheme): VoiceVisualPalette {
  return scheme === 'dark' ? DARK_VOICE_PALETTE : LIGHT_VOICE_PALETTE
}
