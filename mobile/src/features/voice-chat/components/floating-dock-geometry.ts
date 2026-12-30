import type {
  BackgroundCallPermissionsStatus,
  FloatingBubbleMode,
  FloatingBubblePhase
} from '../../../../modules/orca-voice-chat/src/index'
import { createStoredSetting } from '../../../storage/create-stored-setting'
import type {
  AudioFocusPauseState,
  RecorderPhase,
  VoiceCaptureMode,
  VoiceChatState
} from '../types'

export type DockEdge = 'left' | 'right'

export type VoiceOverlayLayoutPrefs = {
  pillEdge: DockEdge
  pillYOffset: number
  cardYOffset: number
}

export type FloatingSafeBounds = {
  minX: number
  maxX: number
  minY: number
  maxY: number
  windowWidth: number
  itemWidth: number
}

export const FLOATING_EDGE_MARGIN_DP = 10
export const FLOATING_BOTTOM_COMPOSER_RESERVE_DP = 88

export const DEFAULT_VOICE_OVERLAY_LAYOUT: VoiceOverlayLayoutPrefs = {
  pillEdge: 'right',
  pillYOffset: 0,
  cardYOffset: 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function computeFloatingSafeBounds(args: {
  windowWidth: number
  windowHeight: number
  topBaseOffset: number
  insetBottom: number
  itemWidth: number
  itemHeight: number
  bottomReserve?: number
}): FloatingSafeBounds {
  const bottomReserve = args.bottomReserve ?? FLOATING_BOTTOM_COMPOSER_RESERVE_DP
  const minX = FLOATING_EDGE_MARGIN_DP
  const maxX = Math.max(minX, args.windowWidth - args.itemWidth - FLOATING_EDGE_MARGIN_DP)
  const minY = Math.max(0, args.topBaseOffset)
  const maxY = Math.max(
    minY,
    args.windowHeight - args.insetBottom - bottomReserve - args.itemHeight
  )
  return {
    minX,
    maxX,
    minY,
    maxY,
    windowWidth: args.windowWidth,
    itemWidth: args.itemWidth
  }
}

export function clampFloatingPoint(
  x: number,
  y: number,
  bounds: FloatingSafeBounds
): { x: number; y: number } {
  return {
    x: clamp(x, bounds.minX, bounds.maxX),
    y: clamp(y, bounds.minY, bounds.maxY)
  }
}

export function snapFloatingToEdge(
  x: number,
  y: number,
  bounds: FloatingSafeBounds
): { edge: DockEdge; x: number; y: number; yOffset: number } {
  const clamped = clampFloatingPoint(x, y, bounds)
  const centerX = clamped.x + bounds.itemWidth / 2
  const edge: DockEdge = centerX < bounds.windowWidth / 2 ? 'left' : 'right'
  const snappedX = edge === 'left' ? bounds.minX : bounds.maxX
  return {
    edge,
    x: snappedX,
    y: clamped.y,
    yOffset: Math.round(clamped.y - bounds.minY)
  }
}

export function resolveDockedPosition(
  edge: DockEdge,
  yOffset: number,
  bounds: FloatingSafeBounds
): { x: number; y: number } {
  const rawX = edge === 'left' ? bounds.minX : bounds.maxX
  const x = clamp(rawX, bounds.minX, bounds.maxX)
  const y = clamp(bounds.minY + yOffset, bounds.minY, bounds.maxY)
  return { x, y }
}

/**
 * Re-clamps a docked floating overlay whenever its actual rendered width/height changes
 * (e.g. narrow 48dp orb expanding into a wide quick-menu capsule or screen rotation).
 * Guarantees `[safeMargin, screenWidth - actualWidth - safeMargin]` with zero right-edge clipping.
 */
export function resolveClampedFloatingOverlayRect(args: {
  edge: DockEdge
  yOffset: number
  windowWidth: number
  windowHeight: number
  topBaseOffset: number
  insetBottom: number
  actualWidth: number
  actualHeight: number
  bottomReserve?: number
}): { x: number; y: number; bounds: FloatingSafeBounds } {
  const safeMaxWidth = Math.max(1, args.windowWidth - FLOATING_EDGE_MARGIN_DP * 2)
  const clampedWidth = clamp(Math.ceil(args.actualWidth), 1, safeMaxWidth)
  const clampedHeight = Math.max(1, Math.ceil(args.actualHeight))
  const bounds = computeFloatingSafeBounds({
    windowWidth: args.windowWidth,
    windowHeight: args.windowHeight,
    topBaseOffset: args.topBaseOffset,
    insetBottom: args.insetBottom,
    itemWidth: clampedWidth,
    itemHeight: clampedHeight,
    bottomReserve: args.bottomReserve
  })
  const pos = resolveDockedPosition(args.edge, args.yOffset, bounds)
  return { x: pos.x, y: pos.y, bounds }
}

export type AnchoredCardLayoutInput = {
  orbX: number
  orbY: number
  orbWidth: number
  orbHeight: number
  orbEdge: DockEdge
  cardWidth: number
  cardHeight: number
  windowWidth: number
  windowHeight: number
  safeTop: number
  safeBottom: number
  keyboardHeight?: number
  horizontalMargin?: number
  bottomComposerReserve?: number
}

export type AnchoredCardLayout = {
  left: number
  top: number
  width: number
  height: number
  expandHorizontal: 'right' | 'left'
  expandVertical: 'down' | 'up'
  anchorShiftX: number
  anchorShiftY: number
  bounds: FloatingSafeBounds
}

/**
 * Anchors the expanded voice card directly to the floating orb's docked `(x, y)` coordinates:
 * - Left-docked orb expands rightward; right-docked orb expands leftward.
 * - Upper-half orb expands downward; lower-half orb lifts upward so the card's bottom aligns with the orb.
 * - Strictly clamped inside `[safeTop, screenHeight - cardHeight - safeBottom - keyboardHeight - reserve]`.
 */
export function computeAnchoredCardLayout(args: AnchoredCardLayoutInput): AnchoredCardLayout {
  const margin = args.horizontalMargin ?? FLOATING_EDGE_MARGIN_DP
  const maxWidth = Math.max(1, args.windowWidth - margin * 2)
  const clampedWidth = clamp(Math.ceil(args.cardWidth), 1, maxWidth)
  const clampedHeight = Math.max(1, Math.ceil(args.cardHeight))
  const keyboardHeight = Math.max(0, args.keyboardHeight ?? 0)
  const bottomReserve = args.bottomComposerReserve ?? FLOATING_BOTTOM_COMPOSER_RESERVE_DP

  const minX = margin
  const maxX = Math.max(minX, args.windowWidth - clampedWidth - margin)
  const minY = Math.max(0, args.safeTop)
  const maxY = Math.max(
    minY,
    args.windowHeight - clampedHeight - args.safeBottom - keyboardHeight - bottomReserve
  )

  const expandHorizontal: 'right' | 'left' = args.orbEdge === 'left' ? 'right' : 'left'
  const rawLeft = args.orbEdge === 'left' ? args.orbX : args.orbX + args.orbWidth - clampedWidth
  const left = clamp(Math.round(rawLeft), minX, maxX)

  const safeBandBottom = maxY + clampedHeight
  const safeBandMidY = (minY + safeBandBottom) / 2
  const orbCenterY = args.orbY + args.orbHeight / 2
  const expandVertical: 'down' | 'up' =
    orbCenterY > safeBandMidY || args.orbY > maxY ? 'up' : 'down'
  const rawTop = expandVertical === 'up' ? args.orbY + args.orbHeight - clampedHeight : args.orbY
  const top = clamp(Math.round(rawTop), minY, maxY)

  const orbCenterX = args.orbX + args.orbWidth / 2
  const cardCenterX = left + clampedWidth / 2
  const cardCenterY = top + clampedHeight / 2
  const anchorShiftX = clamp(Math.round((orbCenterX - cardCenterX) * 0.24), -48, 48)
  const anchorShiftY = clamp(Math.round((orbCenterY - cardCenterY) * 0.28), -40, 40)

  return {
    left,
    top,
    width: clampedWidth,
    height: clampedHeight,
    expandHorizontal,
    expandVertical,
    anchorShiftX,
    anchorShiftY,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      windowWidth: args.windowWidth,
      itemWidth: clampedWidth
    }
  }
}

export function decodeVoiceOverlayLayoutPrefs(raw: string | null): VoiceOverlayLayoutPrefs {
  if (!raw) {
    return DEFAULT_VOICE_OVERLAY_LAYOUT
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return DEFAULT_VOICE_OVERLAY_LAYOUT
    }
    const obj = parsed as Record<string, unknown>
    const pillEdge: DockEdge = obj.pillEdge === 'left' ? 'left' : 'right'
    const pillYOffset =
      typeof obj.pillYOffset === 'number' && Number.isFinite(obj.pillYOffset)
        ? clamp(Math.round(obj.pillYOffset), 0, 2000)
        : 0
    const cardYOffset =
      typeof obj.cardYOffset === 'number' && Number.isFinite(obj.cardYOffset)
        ? clamp(Math.round(obj.cardYOffset), 0, 2000)
        : 0
    return { pillEdge, pillYOffset, cardYOffset }
  } catch {
    return DEFAULT_VOICE_OVERLAY_LAYOUT
  }
}

export function encodeVoiceOverlayLayoutPrefs(prefs: VoiceOverlayLayoutPrefs): string {
  return JSON.stringify(prefs)
}

let cachedVoiceOverlayLayout: VoiceOverlayLayoutPrefs | null = null

export function peekVoiceOverlayLayoutPrefs(): VoiceOverlayLayoutPrefs {
  return cachedVoiceOverlayLayout ?? DEFAULT_VOICE_OVERLAY_LAYOUT
}

const rawVoiceOverlayLayoutStorage = createStoredSetting<VoiceOverlayLayoutPrefs>({
  key: 'orca.voiceChat.layout.v1',
  decode: decodeVoiceOverlayLayoutPrefs,
  encode: encodeVoiceOverlayLayoutPrefs
})

export const voiceOverlayLayoutStorage = {
  async load(): Promise<VoiceOverlayLayoutPrefs> {
    const loaded = await rawVoiceOverlayLayoutStorage.load()
    cachedVoiceOverlayLayout = loaded
    return loaded
  },
  save(prefs: VoiceOverlayLayoutPrefs): Promise<void> {
    cachedVoiceOverlayLayout = prefs
    return rawVoiceOverlayLayoutStorage.save(prefs)
  }
}

export function formatCallElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export const SYSTEM_BUBBLE_EDGE_MARGIN_DP = 10
export const SYSTEM_BUBBLE_TOP_EXTRA_DP = 12
export const SYSTEM_BUBBLE_BOTTOM_EXTRA_DP = 24

/** Mirrors `FloatingVoiceBubbleView.kt` safe screen bounds (excluding status + navigation bars). */
export function computeSystemBubbleBounds(args: {
  screenWidth: number
  screenHeight: number
  statusBarHeight: number
  navBarHeight: number
  bubbleSize: number
}): FloatingSafeBounds {
  const minX = SYSTEM_BUBBLE_EDGE_MARGIN_DP
  const maxX = Math.max(minX, args.screenWidth - args.bubbleSize - SYSTEM_BUBBLE_EDGE_MARGIN_DP)
  const minY = Math.max(0, args.statusBarHeight + SYSTEM_BUBBLE_TOP_EXTRA_DP)
  const maxY = Math.max(
    minY,
    args.screenHeight - args.navBarHeight - args.bubbleSize - SYSTEM_BUBBLE_BOTTOM_EXTRA_DP
  )
  return {
    minX,
    maxX,
    minY,
    maxY,
    windowWidth: args.screenWidth,
    itemWidth: args.bubbleSize
  }
}

export function snapSystemBubbleToEdge(
  x: number,
  y: number,
  bounds: FloatingSafeBounds
): { edge: DockEdge; x: number; y: number; yRatio: number } {
  const snapped = snapFloatingToEdge(x, y, bounds)
  const spanY = Math.max(1, bounds.maxY - bounds.minY)
  const yRatio = clamp((snapped.y - bounds.minY) / spanY, 0, 1)
  return { edge: snapped.edge, x: snapped.x, y: snapped.y, yRatio }
}

export type BackgroundCallReadiness =
  | { ready: true; warning: string | null }
  | { ready: false; missing: 'record_audio' | 'overlay'; message: string }

/** Validates Android 14+ foreground service + overlay prerequisites without crashing when denied. */
export function evaluateBackgroundCallReadiness(
  perms: BackgroundCallPermissionsStatus | null,
  mode: FloatingBubbleMode = 'call'
): BackgroundCallReadiness {
  if (!perms || !perms.recordAudioGranted) {
    return {
      ready: false,
      missing: 'record_audio',
      message:
        mode === 'standby'
          ? '请先授予麦克风权限后再开启发语音桌面悬浮球'
          : '请先授予麦克风权限后再开启后台悬浮通话'
    }
  }
  if (!perms.overlayGranted) {
    return {
      ready: false,
      missing: 'overlay',
      message: '请先开启「显示在其他应用上层」悬浮窗权限'
    }
  }
  if (!perms.notificationsGranted && perms.androidApiLevel >= 33) {
    return {
      ready: true,
      warning: '未开启通知权限，部分机型状态栏将不显示常驻条，建议开启防后台被杀'
    }
  }
  return { ready: true, warning: null }
}

export function deriveFloatingBubblePhase(args: {
  state: VoiceChatState
  recorderPhase: RecorderPhase
  muted: boolean
  audioFocusPaused: AudioFocusPauseState
  connected: boolean
  captureMode?: VoiceCaptureMode
}): FloatingBubblePhase {
  if (args.audioFocusPaused !== 'none') {
    return 'focus_paused'
  }
  if (!args.connected) {
    return 'disconnected'
  }
  if (args.muted) {
    return 'muted'
  }
  if (args.state === 'error') {
    return 'error'
  }
  if (args.state === 'speaking') {
    return 'speaking'
  }
  if (args.state === 'sending' || args.state === 'waiting_reply') {
    return args.state
  }
  if (args.recorderPhase === 'capturing') {
    return 'capturing'
  }
  if (args.captureMode && args.captureMode !== 'hands_free') {
    return 'standby'
  }
  return 'listening'
}
